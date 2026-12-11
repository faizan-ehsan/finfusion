import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { autopayRules, autopayRuns, billReminders, bills, outbox } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { KycClient } from '../clients/kyc.client.js';
import { RiskService } from '../policy/risk.service.js';
import { billerPseudoUserId } from '../policy/counterparty.js';
import { feeFromBps } from '../policy/fee.policy.js';
import { loadPaymentsEnv } from '../config/env.js';
import { BillerGateway } from '../bills/biller.gateway.js';
import { BillsService, type BillView } from '../bills/bills.service.js';
import type { CreateAutopayDto, UpdateAutopayDto } from './autopay.dto.js';

export type AutopayStatus = 'active' | 'paused' | 'cancelled';
export type AutopayRunStatus = 'pending' | 'succeeded' | 'failed' | 'skipped';

/** Why a rule declined to pay. Mirrors `autopayFailureReason` in the contracts. */
export type FailureReason =
  | 'over_cap'
  | 'insufficient_funds'
  | 'biller_error'
  | 'limit_exceeded'
  | 'attempts_exhausted';

export interface AutopayView {
  id: string;
  billerId: string;
  billerName: string;
  category: string;
  reference: string;
  asset: string;
  /** The per-payment ceiling, major units. */
  maxAmount: string;
  payDaysBefore: number;
  status: AutopayStatus;
  consecutiveFailures: number;
  lastRunAt: string | null;
  lastBillId: string | null;
  lastError: string | null;
  nextCheckAt: string | null;
  createdAt: string;
}

const BILL_SCALE = 2;

/**
 * Auto-pay: a standing instruction to pay one billed account (M04 §4).
 *
 * ## What "server-enforced limits" means here, precisely
 *
 * P04 and M04 both use the phrase, and it is worth being exact because there
 * are four separate limits and only one of them belongs to the user:
 *
 * 1. **The rule's cap**, checked in `examine()` against the bill the biller
 *    actually issued. The client is not present when this runs, so nothing it
 *    said at any point can be trusted to hold now — the number is read from the
 *    row and compared on the server. This is the one the feature exists for: a
 *    utility that bills ten times the usual amount must not be paid silently.
 * 2. **A ceiling on that cap** (`AUTOPAY_MAX_CAP_USD`), so agreeing in advance
 *    to pay "whatever the bill says" has a bound nobody can raise by getting
 *    verified.
 * 3. **The tier's per-transaction limit**, enforced at *creation* against the
 *    cap, while the user is present and can satisfy step-up. A cap can
 *    therefore never exceed what a single manual payment would be allowed.
 * 4. **Tier daily/monthly totals and velocity**, evaluated on every run through
 *    `BillsService.pay`, because those protect against a compromised account
 *    draining through a standing instruction.
 *
 * ## Step-up is taken at creation
 *
 * Nobody is present at run time, so a re-authentication prompt is unanswerable
 * then. Skipping it at run time instead would make "create a rule" a way to
 * spend money that a single payment would have challenged. Requiring it once,
 * at creation, authorises the whole instruction — and raising the cap later is
 * treated as a fresh authorisation for the same reason.
 *
 * ## Paying twice is impossible, not merely unlikely
 *
 * Two independent constraints, either of which would be sufficient:
 * `UNIQUE (rule_id, period)` on the run log means one claim per billing period,
 * and the ledger key `bill:<billId>` means one entry per bill. They fail
 * differently — the first stops a second *attempt*, the second stops a second
 * *posting* — and that is the point of having both.
 */
@Injectable()
export class AutopayService {
  private readonly logger = new Logger(AutopayService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly billers: BillerGateway,
    private readonly bills: BillsService,
    private readonly money: MoneyClient,
    private readonly risk: RiskService,
    private readonly kyc: KycClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Rules -----------------------------------------------------------------

  async create(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean; idempotencyKey: string },
    dto: CreateAutopayDto,
  ): Promise<AutopayView> {
    const biller = this.billers.find(dto.billerId);
    if (!biller) throw new NotFoundException(`Unknown biller: ${dto.billerId}`);

    const asset = (dto.asset ?? 'USD').toUpperCase();
    const scale = await this.money.assetScale(asset);
    if (scale !== BILL_SCALE) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Bills are issued in two-decimal currencies; ${asset} has ${scale}.`,
        [{ field: 'asset', issue: 'unsupported_scale' }],
      );
    }

    const reference = dto.reference.trim();
    const capMinor = this.parseCap(dto.maxAmount, scale);

    // Replay before anything else has an effect.
    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) return this.view(existing);

    // The gate a single payment of this size would face — including step-up,
    // which throws here, where the user is present and can answer it.
    await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: billerPseudoUserId(biller.id, reference),
      asset,
      amountMinor: capMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'contact',
      kind: 'autopay',
    });

    try {
      const [created] = await this.db
        .insert(autopayRules)
        .values({
          userId: ctx.userId,
          billerId: biller.id,
          billerName: biller.name,
          reference,
          asset,
          maxAmountMinor: capMinor.toString(),
          payDaysBefore: dto.payDaysBefore ?? this.env.BILL_REMINDER_DAYS_BEFORE,
          status: 'active',
          // Due immediately: a rule created today should notice today's bill,
          // not wait out an interval. `examine` is a no-op when nothing is due.
          nextCheckAt: new Date(),
          idempotencyKey: ctx.idempotencyKey,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();
      return this.view(created);
    } catch (e) {
      const message = (e as Error).message;
      if (/autopay_rules_account_uq/.test(message)) {
        throw new DomainError(
          ErrorCode.CONFLICT,
          `You already have an auto-pay rule for this ${biller.name} account.`,
          [{ field: 'reference', issue: 'rule_exists' }],
        );
      }
      if (/autopay_rules_idem_uq|duplicate key/.test(message)) {
        const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
        if (winner) return this.view(winner);
      }
      throw e;
    }
  }

  async list(userId: string): Promise<AutopayView[]> {
    const rows = (await this.db
      .select()
      .from(autopayRules)
      .where(and(eq(autopayRules.userId, userId), sql`${autopayRules.status} <> 'cancelled'`))
      .orderBy(asc(autopayRules.createdAt))) as RuleRow[];
    return rows.map((r) => this.view(r));
  }

  async get(userId: string, id: string): Promise<AutopayView> {
    return this.view(await this.owned(userId, id));
  }

  /**
   * Enable/disable, change the cap, change how early it pays.
   *
   * Raising the cap re-runs the risk gate; lowering it does not. The asymmetry
   * is deliberate: raising it is a new authorisation to spend more, which is
   * exactly what a compromised session would do, while lowering it can only
   * reduce what the account is exposed to.
   */
  async update(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean },
    id: string,
    dto: UpdateAutopayDto,
  ): Promise<AutopayView> {
    const rule = await this.owned(ctx.userId, id);
    if (rule.status === 'cancelled') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'This rule was cancelled.', [
        { issue: 'rule_cancelled' },
      ]);
    }

    const patch: Record<string, unknown> = { updatedAt: new Date() };

    if (dto.maxAmount !== undefined) {
      const next = this.parseCap(dto.maxAmount, BILL_SCALE);
      if (next > BigInt(rule.maxAmountMinor)) {
        await this.risk.assess({
          senderId: ctx.userId,
          tier: ctx.tier,
          recipientId: billerPseudoUserId(rule.billerId, rule.reference),
          asset: rule.asset,
          amountMinor: next,
          hasStepUp: ctx.hasStepUp,
          channel: 'contact',
          kind: 'autopay',
        });
      }
      patch.maxAmountMinor = next.toString();
    }

    if (dto.payDaysBefore !== undefined) patch.payDaysBefore = dto.payDaysBefore;

    if (dto.enabled !== undefined) {
      patch.status = dto.enabled ? 'active' : 'paused';
      // The constraint requires an active rule to know when it is next examined,
      // and a paused one has no business sitting in the queue. Re-enabling
      // checks immediately rather than waiting out an interval: someone who has
      // just fixed whatever paused it wants to see it work.
      patch.nextCheckAt = dto.enabled ? new Date() : null;
      // Re-enabling forgives the failure streak. Otherwise a rule paused after
      // two failures would pause again on its next single failure, which reads
      // as the fix not having worked.
      if (dto.enabled) {
        patch.consecutiveFailures = 0;
        patch.lastError = null;
      }
    }

    const [updated] = await this.db
      .update(autopayRules)
      .set(patch)
      .where(eq(autopayRules.id, id))
      .returning();
    return this.view(updated);
  }

  async cancel(userId: string, id: string): Promise<void> {
    await this.owned(userId, id);
    await this.db
      .update(autopayRules)
      .set({ status: 'cancelled', nextCheckAt: null, updatedAt: new Date() })
      .where(eq(autopayRules.id, id));
  }

  /** The attempt log for one rule — what happened each billing period. */
  async runs(userId: string, id: string): Promise<
    Array<{
      period: string;
      status: AutopayRunStatus;
      billId: string | null;
      attempts: number;
      reason: string | null;
      occurredAt: string;
    }>
  > {
    await this.owned(userId, id);
    const rows = await this.db
      .select()
      .from(autopayRuns)
      .where(eq(autopayRuns.ruleId, id))
      .orderBy(sql`${autopayRuns.period} DESC`)
      .limit(24);
    return rows.map((r) => ({
      period: r.period,
      status: r.status,
      billId: r.billId,
      attempts: r.attempts,
      reason: r.reason,
      occurredAt: r.updatedAt.toISOString(),
    }));
  }

  // --- The runner ------------------------------------------------------------

  /**
   * Examines every rule that is due.
   *
   * Ordered by `next_check_at` and capped, for the reason P4.3 learned the hard
   * way about the scheduler: an unordered `LIMIT` can return the same rows every
   * tick and starve the rest with nothing reporting it.
   */
  async runDue(now = new Date()): Promise<{ paid: number; skipped: number; failed: number }> {
    const due = (await this.db
      .select()
      .from(autopayRules)
      .where(
        and(
          eq(autopayRules.status, 'active'),
          sql`${autopayRules.nextCheckAt} IS NOT NULL`,
          lte(autopayRules.nextCheckAt, now),
        ),
      )
      .orderBy(asc(autopayRules.nextCheckAt))
      .limit(100)) as RuleRow[];

    let paid = 0;
    let skipped = 0;
    let failed = 0;

    for (const rule of due) {
      try {
        const outcome = await this.examine(rule, now);
        if (outcome === 'paid') paid++;
        else if (outcome === 'skipped') skipped++;
        else if (outcome === 'failed') failed++;
      } catch (e) {
        // Swallowed per rule, not per batch: one broken rule must not stop
        // everybody else's electricity being paid.
        this.logger.error(`autopay rule ${rule.id} failed: ${(e as Error).message}`);
      } finally {
        await this.reschedule(rule.id, now).catch(() => undefined);
      }
    }

    return { paid, skipped, failed };
  }

  private async examine(rule: RuleRow, now: Date): Promise<'paid' | 'skipped' | 'failed' | 'idle'> {
    let bill: BillView;
    try {
      bill = await this.bills.fetch(rule.userId, {
        billerId: rule.billerId,
        reference: rule.reference,
        asset: rule.asset,
      });
    } catch (e) {
      const code = e instanceof DomainError ? e.code : null;
      if (code === ErrorCode.SERVICE_UNAVAILABLE) {
        // The biller is down. Nothing to claim — we do not even know which
        // period this would have been — so leave everything alone and let the
        // next tick try. Telling the user a utility's website is slow is noise.
        this.logger.warn(`autopay ${rule.id}: biller unavailable, will retry`);
        return 'idle';
      }
      // A reference the biller no longer recognises is a real problem the user
      // has to fix, and no amount of retrying will.
      await this.recordRuleFailure(rule, `biller_error`, (e as Error).message);
      await this.emitFailure(rule, null, 'biller_error', null, await this.willPause(rule.id));
      return 'failed';
    }

    const period = bill.period;
    const run = await this.claim(rule.id, period);
    if (!run) return 'idle'; // another runner won it, or the period is closed
    if (run.nextAttemptAt && run.nextAttemptAt.getTime() > now.getTime()) return 'idle';

    // --- Things that are not failures ---------------------------------------
    if (bill.alreadyPaid || bill.status === 'paid') {
      await this.closeRun(run.id, 'skipped', {
        billId: bill.id,
        reason: bill.alreadyPaid
          ? 'The biller reports this bill was already settled.'
          : 'This bill was already paid from the app.',
      });
      // The account is healthy — somebody paid it. Forgiving the streak stops a
      // month of manual payments from eventually pausing the rule.
      await this.clearFailures(rule.id);
      return 'skipped';
    }

    // --- The cap, checked on the server against what the biller issued -------
    const billMinor = toMinor(bill.amount, BILL_SCALE);
    const feeMinor = feeFromBps(billMinor, this.env.BILL_FEE_BPS);
    // Compared against the gross that will leave the wallet, fee included: a cap
    // is a statement about money leaving, and excluding our own fee would let a
    // payment exceed the number the user set by exactly that fee.
    const chargeMinor = billMinor + feeMinor;
    const capMinor = BigInt(rule.maxAmountMinor);

    if (chargeMinor > capMinor) {
      await this.closeRun(run.id, 'skipped', {
        billId: bill.id,
        reason:
          `Bill of ${toMajor(chargeMinor, BILL_SCALE)} ${bill.asset} is above your ` +
          `${toMajor(capMinor, BILL_SCALE)} limit. It was not paid.`,
      });
      // Not a failure of the rule — this is the rule working. Counting it would
      // eventually pause the one protection the user set up.
      await this.emitFailure(rule, bill, 'over_cap', chargeMinor, false);
      return 'skipped';
    }

    // --- Is it time yet? -----------------------------------------------------
    const payAt = new Date(
      new Date(bill.dueDate).getTime() - rule.payDaysBefore * 24 * 60 * 60 * 1000,
    );
    if (now.getTime() < payAt.getTime()) {
      // The period is claimed and the bill is known; just not yet. Recording the
      // wake-up time on the run means the rule does not have to re-derive it.
      await this.db
        .update(autopayRuns)
        .set({ billId: bill.id, nextAttemptAt: payAt, updatedAt: new Date() })
        .where(eq(autopayRuns.id, run.id));
      return 'idle';
    }

    // --- Pay ------------------------------------------------------------------
    // Stamped on the bill *before* payment so `bill.paid` carries the rule id.
    // The event contract makes that field nullable precisely so a consumer can
    // tell "a person paid this" from "a rule did"; setting it afterwards would
    // publish the event with a null and correct it later, which no consumer
    // would ever see.
    await this.db
      .update(bills)
      .set({ autopayRuleId: rule.id })
      .where(and(eq(bills.id, bill.id), isNull(bills.autopayRuleId)));

    try {
      await this.bills.pay(
        {
          userId: rule.userId,
          // Read live rather than snapshotted at creation: a user downgraded
          // after failed re-verification must not keep the limits of a tier they
          // no longer hold. Falls back to tier0 if KYC is unreachable.
          tier: await this.kyc.tierOf(rule.userId),
          // Authorised when the rule was created. Nobody is here now.
          hasStepUp: true,
        },
        bill.id,
      );

      await this.closeRun(run.id, 'succeeded', { billId: bill.id, reason: null });
      await this.db
        .update(autopayRules)
        .set({
          consecutiveFailures: 0,
          lastRunAt: now,
          lastBillId: bill.id,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(autopayRules.id, rule.id));
      return 'paid';
    } catch (e) {
      return this.handlePaymentFailure(rule, bill, run, chargeMinor, e as Error, now);
    }
  }

  /**
   * What to do when the payment itself was refused.
   *
   * The distinction that matters is retryable versus not. Out of money is
   * retryable — people get paid — so the period stays open with a backoff and
   * the user is told once, immediately, because topping up is something they can
   * act on. A limit refusal is not retryable inside this period and needs
   * different advice, so it closes the period.
   */
  private async handlePaymentFailure(
    rule: RuleRow,
    bill: BillView,
    run: RunRow,
    chargeMinor: bigint,
    error: Error,
    now: Date,
  ): Promise<'failed' | 'idle'> {
    const code = error instanceof DomainError ? error.code : null;
    const attempts = run.attempts + 1;

    if (code === ErrorCode.LIMIT_EXCEEDED || code === ErrorCode.STEP_UP_REQUIRED) {
      await this.closeRun(run.id, 'failed', { billId: bill.id, reason: error.message });
      await this.recordRuleFailure(rule, 'limit_exceeded', error.message);
      await this.emitFailure(
        rule,
        bill,
        'limit_exceeded',
        chargeMinor,
        await this.willPause(rule.id),
      );
      return 'failed';
    }

    const exhausted = attempts >= this.env.AUTOPAY_MAX_ATTEMPTS;
    const backoffSeconds = this.env.AUTOPAY_RETRY_BASE_SECONDS * 2 ** (attempts - 1);

    await this.db
      .update(autopayRuns)
      .set({
        attempts,
        status: exhausted ? 'failed' : 'pending',
        nextAttemptAt: exhausted ? null : new Date(now.getTime() + backoffSeconds * 1000),
        billId: bill.id,
        reason: error.message,
        updatedAt: now,
      })
      .where(eq(autopayRuns.id, run.id));

    const reason: FailureReason =
      code === ErrorCode.INSUFFICIENT_FUNDS ? 'insufficient_funds' : 'biller_error';

    if (exhausted) {
      await this.recordRuleFailure(rule, 'attempts_exhausted', error.message);
      await this.emitFailure(
        rule,
        bill,
        'attempts_exhausted',
        chargeMinor,
        await this.willPause(rule.id),
      );
      return 'failed';
    }

    // Told on the first attempt, not only at exhaustion. "We could not pay your
    // electricity, top up and we will try again" is actionable now; the same
    // message three days later, after the due date, is a notification about
    // something that has already gone wrong.
    if (attempts === 1) {
      await this.emitFailure(rule, bill, reason, chargeMinor, false);
    }
    return 'idle';
  }

  // --- Reminders -------------------------------------------------------------

  /**
   * Reminds people about bills nothing is going to pay for them.
   *
   * Reads the biller directly rather than going through `BillsService.fetch`,
   * on purpose: a reminder is us looking, not the user, and creating bill rows
   * and `bill.fetched` events on their behalf would put activity in their
   * history that they did not perform.
   *
   * Saved billers with an active rule are skipped. Reminding somebody about a
   * bill that is already being handled automatically is the kind of message
   * that teaches people to ignore the channel.
   */
  async sendDueReminders(now = new Date()): Promise<number> {
    const horizonDays = this.env.BILL_REMINDER_DAYS_BEFORE;

    // Saved billers with no active rule for the same account.
    const candidates = (await this.db.execute(sql`
      SELECT s.user_id, s.biller_id, s.reference
        FROM payments.saved_billers s
        LEFT JOIN payments.autopay_rules r
          ON r.user_id = s.user_id
         AND r.biller_id = s.biller_id
         AND r.reference = s.reference
         AND r.status = 'active'
       WHERE r.id IS NULL
       ORDER BY s.created_at ASC
       LIMIT 500
    `)) as unknown as Array<{ user_id: string; biller_id: string; reference: string }>;

    let sent = 0;
    for (const c of candidates) {
      try {
        if (await this.remindOne(c.user_id, c.biller_id, c.reference, horizonDays, now)) sent++;
      } catch (e) {
        this.logger.warn(`reminder for ${c.biller_id}/${c.reference} failed: ${(e as Error).message}`);
      }
    }
    return sent;
  }

  private async remindOne(
    userId: string,
    billerId: string,
    reference: string,
    horizonDays: number,
    now: Date,
  ): Promise<boolean> {
    const biller = this.billers.find(billerId);
    if (!biller) return false;

    let simulated;
    try {
      simulated = this.billers.fetch(billerId, reference, now);
    } catch {
      // A biller outage or a reference that no longer resolves is not something
      // to tell somebody about at reminder time. If they have a rule, that path
      // reports it; if they do not, there is nothing they were waiting for.
      return false;
    }
    if (simulated.alreadyPaid) return false;

    const days = Math.ceil((simulated.dueDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
    if (days > horizonDays) return false;

    // Already paid it from the app this period? Then there is nothing to remind.
    const [paidAlready] = await this.db
      .select({ id: bills.id })
      .from(bills)
      .where(
        and(
          eq(bills.userId, userId),
          eq(bills.billerId, billerId),
          eq(bills.reference, reference),
          eq(bills.period, simulated.period),
          eq(bills.status, 'paid'),
        ),
      )
      .limit(1);
    if (paidAlready) return false;

    const totalMinor = simulated.amountMinor + simulated.surchargeMinor;

    // The insert and the event in one transaction. The unique index is what
    // makes a second reminder impossible; doing the insert first means a
    // duplicate is refused *before* an event exists to deliver.
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(billReminders).values({
          userId,
          billerId,
          reference,
          period: simulated.period,
          dueDate: simulated.dueDate,
        });

        await tx.insert(outbox).values({
          topic: Topics.bill.dueReminder,
          payload: buildEvent({
            type: Topics.bill.dueReminder,
            aggregateId: `${billerId}:${reference}:${simulated.period}`,
            traceId: TraceContext.get()?.traceId ?? `${billerId}:${simulated.period}`,
            actor: userId,
            payload: {
              userId,
              billerId,
              billerName: biller.name,
              category: biller.category,
              reference,
              period: simulated.period,
              asset: 'USD',
              amount: toMajor(totalMinor, BILL_SCALE),
              dueDate: simulated.dueDate.toISOString(),
              daysUntilDue: days,
            },
          }),
        });
      });
      return true;
    } catch (e) {
      if (/bill_reminders_uq|duplicate key/.test((e as Error).message)) return false;
      throw e;
    }
  }

  // --- Internals -------------------------------------------------------------

  private parseCap(major: string, scale: number): bigint {
    let capMinor: bigint;
    try {
      capMinor = toMinor(major, scale);
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [
        { field: 'maxAmount', issue: 'invalid_for_asset_scale' },
      ]);
    }
    if (capMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'The limit must be greater than zero', [
        { field: 'maxAmount', issue: 'must_be_positive' },
      ]);
    }
    const ceiling = BigInt(Math.round(this.env.AUTOPAY_MAX_CAP_USD * 100));
    if (capMinor > ceiling) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `An auto-pay limit cannot exceed ${toMajor(ceiling, scale)}.`,
        [{ field: 'maxAmount', issue: 'above_ceiling' }],
      );
    }
    return capMinor;
  }

  /**
   * Claims this rule's billing period, or returns the open claim.
   *
   * `ON CONFLICT DO NOTHING` plus a re-read is what makes two runners racing on
   * the same rule safe: one inserts, the other reads what the winner wrote.
   * Returns null when the period is already closed.
   */
  private async claim(ruleId: string, period: string): Promise<RunRow | null> {
    const [inserted] = await this.db
      .insert(autopayRuns)
      .values({ ruleId, period, status: 'pending' })
      .onConflictDoNothing()
      .returning();
    if (inserted) return inserted;

    const [existing] = await this.db
      .select()
      .from(autopayRuns)
      .where(and(eq(autopayRuns.ruleId, ruleId), eq(autopayRuns.period, period)))
      .limit(1);
    if (!existing || existing.status !== 'pending') return null;
    return existing;
  }

  private async closeRun(
    id: number,
    status: AutopayRunStatus,
    o: { billId: string | null; reason: string | null },
  ): Promise<void> {
    await this.db
      .update(autopayRuns)
      .set({ status, billId: o.billId, reason: o.reason, nextAttemptAt: null, updatedAt: new Date() })
      .where(eq(autopayRuns.id, id));
  }

  private async recordRuleFailure(
    rule: RuleRow,
    reason: FailureReason,
    message: string,
  ): Promise<void> {
    const failures = rule.consecutiveFailures + 1;
    const pause = failures >= this.env.AUTOPAY_PAUSE_AFTER_FAILURES;
    await this.db
      .update(autopayRules)
      .set({
        consecutiveFailures: failures,
        lastError: `${reason}: ${message}`.slice(0, 500),
        lastRunAt: new Date(),
        updatedAt: new Date(),
        // A rule against an account that plainly cannot pay should stop and say
        // so, not retry monthly forever while the user believes their
        // electricity is handled.
        ...(pause ? { status: 'paused' as const, nextCheckAt: null } : {}),
      })
      .where(eq(autopayRules.id, rule.id));
  }

  /** Whether the failure just recorded took the rule over the pause threshold. */
  private async willPause(ruleId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ status: autopayRules.status })
      .from(autopayRules)
      .where(eq(autopayRules.id, ruleId))
      .limit(1);
    return row?.status === 'paused';
  }

  private async clearFailures(ruleId: string): Promise<void> {
    await this.db
      .update(autopayRules)
      .set({ consecutiveFailures: 0, lastError: null, updatedAt: new Date() })
      .where(eq(autopayRules.id, ruleId));
  }

  private async reschedule(ruleId: string, now: Date): Promise<void> {
    const next = new Date(now.getTime() + this.env.AUTOPAY_CHECK_INTERVAL_HOURS * 3_600_000);
    // Only while still active: a rule paused during this pass must not be put
    // back in the queue by the very pass that paused it, which would undo the
    // pause silently.
    await this.db
      .update(autopayRules)
      .set({ nextCheckAt: next, updatedAt: now })
      .where(and(eq(autopayRules.id, ruleId), eq(autopayRules.status, 'active')));
  }

  private async emitFailure(
    rule: RuleRow,
    bill: BillView | null,
    reason: FailureReason,
    chargeMinor: bigint | null,
    paused: boolean,
  ): Promise<void> {
    await this.db.insert(outbox).values({
      topic: Topics.bill.autopayFailed,
      payload: buildEvent({
        type: Topics.bill.autopayFailed,
        aggregateId: rule.id,
        traceId: rule.traceId ?? TraceContext.get()?.traceId ?? rule.id,
        actor: rule.userId,
        payload: {
          ruleId: rule.id,
          userId: rule.userId,
          billerId: rule.billerId,
          billerName: rule.billerName ?? rule.billerId,
          reference: rule.reference,
          period: bill?.period ?? 'unknown',
          reason,
          // Null rather than zero when there is no bill: a biller outage leaves
          // nothing to name an amount on, and 0.00 would read as a free bill.
          asset: bill ? bill.asset : null,
          amount: chargeMinor === null ? null : toMajor(chargeMinor, BILL_SCALE),
          cap: toMajor(BigInt(rule.maxAmountMinor), BILL_SCALE),
          paused,
        },
      }),
    });
  }

  private async findByKey(userId: string, key: string): Promise<RuleRow | undefined> {
    const [row] = await this.db
      .select()
      .from(autopayRules)
      .where(and(eq(autopayRules.userId, userId), eq(autopayRules.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private async owned(userId: string, id: string): Promise<RuleRow> {
    const [row] = await this.db.select().from(autopayRules).where(eq(autopayRules.id, id)).limit(1);
    // Same message for "not yours" as for "does not exist", so this endpoint
    // cannot be used to discover which rule ids are real.
    if (!row || row.userId !== userId) throw new NotFoundException('Auto-pay rule not found');
    return row;
  }

  private view(row: RuleRow): AutopayView {
    const biller = this.billers.find(row.billerId);
    return {
      id: row.id,
      billerId: row.billerId,
      billerName: row.billerName ?? biller?.name ?? row.billerId,
      category: biller?.category ?? 'unknown',
      reference: row.reference,
      asset: row.asset,
      maxAmount: toMajor(BigInt(row.maxAmountMinor), BILL_SCALE),
      payDaysBefore: row.payDaysBefore,
      status: row.status,
      consecutiveFailures: row.consecutiveFailures,
      lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
      lastBillId: row.lastBillId,
      lastError: row.lastError,
      nextCheckAt: row.nextCheckAt ? row.nextCheckAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

interface RuleRow {
  id: string;
  userId: string;
  billerId: string;
  billerName: string | null;
  reference: string;
  asset: string;
  maxAmountMinor: string;
  payDaysBefore: number;
  status: AutopayStatus;
  consecutiveFailures: number;
  lastRunAt: Date | null;
  lastBillId: string | null;
  lastError: string | null;
  nextCheckAt: Date | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface RunRow {
  id: number;
  ruleId: string;
  period: string;
  status: AutopayRunStatus;
  billId: string | null;
  attempts: number;
  nextAttemptAt: Date | null;
  reason: string | null;
  createdAt: Date;
  updatedAt: Date;
}
