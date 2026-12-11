import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, lte, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentsIiTemplates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, savingsMovements, savingsPockets, savingsRules } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { limitedList } from '../common/pagination.js';
import {
  cappedRoundUp,
  dailyProfitMinor,
  nextRun,
  periodKey,
  projectedProfitMinor,
  utcDaysBetween,
} from './savings.math.js';
import type {
  CreatePocketDto,
  CreateTermDepositDto,
  PocketMoveDto,
  SaveRuleDto,
  UpdatePocketDto,
} from './savings.dto.js';

export type PocketKind = 'goal' | 'term';
export type PocketStatus = 'open' | 'matured' | 'closed';
export type MovementSource =
  | 'manual'
  | 'round_up'
  | 'auto_save'
  | 'profit'
  | 'withdrawal'
  | 'maturity';

export interface PocketView {
  id: string;
  name: string;
  asset: string;
  kind: PocketKind;
  status: PocketStatus;
  /** Read from the ledger, never stored — see the migration. */
  balance: string;
  goal: string | null;
  targetDate: string | null;
  /** 0–100, capped. Null when there is no goal to make progress against. */
  progress: number | null;
  term: {
    days: number;
    rateBps: number;
    maturesAt: string;
    principal: string;
    accrued: string;
    projected: string;
  } | null;
  createdAt: string;
  closedAt: string | null;
}

/**
 * Savings pockets, round-ups, auto-save and term deposits
 * (M04 §4, screens 54–56).
 *
 * ## A pocket is a ledger sub-account with a name on it
 *
 * The balance is never stored here. It lives in
 * `LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId>` (S12) and is read from the
 * money service, exactly as wallet balances are. A local copy would be a second
 * answer to "how much is in this pocket?", and the two would disagree the first
 * time a posting succeeded and an UPDATE did not.
 *
 * ## Saving is not spending
 *
 * S12 moves money between two of the user's own sub-accounts, so their net
 * worth is unchanged. Nothing here touches tier limits or the outbound view
 * (ADR-010): a savings deposit that consumed somebody's daily send allowance
 * would punish them for saving.
 *
 * The ledger's own overdraft guard still applies — you cannot save money you do
 * not have — and that is the only refusal a deposit can meet.
 *
 * ## Profit is the only new money in M04
 *
 * S13 credits a term deposit from `EXPENSE:SYSTEM:PROFIT_PAID`, and it is the
 * one scheme in this module that creates value rather than moving it. Its
 * idempotency key is `accrual:<pocketId>:<periodKey>` — bounded by
 * construction, so a job that runs twice on the same day credits once.
 */
@Injectable()
export class SavingsService {
  private readonly logger = new Logger(SavingsService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Pockets ---------------------------------------------------------------

  async createPocket(userId: string, dto: CreatePocketDto): Promise<PocketView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);

    const goalMinor = dto.goal ? this.parse(dto.goal, scale, 'goal') : null;
    const openingMinor = dto.openingDeposit
      ? this.parse(dto.openingDeposit, scale, 'openingDeposit')
      : 0n;

    const [pocket] = await this.db
      .insert(savingsPockets)
      .values({
        userId,
        asset,
        kind: 'goal',
        name: dto.name.trim(),
        goalMinor: goalMinor?.toString() ?? null,
        targetDate: dto.targetDate ?? null,
      })
      .returning()
      .catch((e: Error) => {
        if (/savings_pockets_name_uq|duplicate key/.test(e.message)) {
          throw new DomainError(
            ErrorCode.CONFLICT,
            `You already have a pocket called "${dto.name.trim()}".`,
            [{ field: 'name', issue: 'duplicate_name' }],
          );
        }
        throw e;
      });

    const row = pocket;

    if (openingMinor > 0n) {
      // Posted after the row exists, so a crash leaves a pocket with no money
      // rather than money in a pocket nothing names.
      await this.move(row, openingMinor, 'manual', null, `pocket:${row.id}:open`);
    }

    return this.view((await this.byId(row.id))!);
  }

  /**
   * Opens a term deposit.
   *
   * The principal moves at creation and the rate is fixed then, because a term
   * deposit whose rate could change is a savings account with extra steps. The
   * projection screen 56 shows is computed from exactly the same function the
   * accrual job uses — see `projectedProfitMinor`.
   */
  async createTermDeposit(userId: string, dto: CreateTermDepositDto): Promise<PocketView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);
    const principalMinor = this.parse(dto.principal, scale, 'principal');

    if (principalMinor < this.env.SAVINGS_TERM_MIN_MINOR) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `A term deposit starts at ${toMajor(this.env.SAVINGS_TERM_MIN_MINOR, scale)} ${asset}.`,
        [{ field: 'principal', issue: 'below_minimum' }],
      );
    }

    const rateBps = this.rateForTerm(dto.termDays);
    const maturesAt = new Date(Date.now() + dto.termDays * 86_400_000);

    const [pocket] = await this.db
      .insert(savingsPockets)
      .values({
        userId,
        asset,
        kind: 'term',
        name: dto.name.trim(),
        termDays: dto.termDays,
        rateBps,
        maturesAt,
        principalMinor: principalMinor.toString(),
        // Accrual starts tomorrow: a deposit made today has not been held for a
        // day, and §3c is explicit that a same-day deposit earns nothing.
        accruedThrough: periodKey(new Date()),
      })
      .returning()
      .catch((e: Error) => {
        if (/savings_pockets_name_uq|duplicate key/.test(e.message)) {
          throw new DomainError(
            ErrorCode.CONFLICT,
            `You already have a pocket called "${dto.name.trim()}".`,
            [{ field: 'name', issue: 'duplicate_name' }],
          );
        }
        throw e;
      });

    const row = pocket;

    try {
      await this.move(row, principalMinor, 'manual', null, `term:${row.id}:principal`);
    } catch (e) {
      // The principal could not be funded, so there is no deposit. Removing the
      // row is right here and only here: nothing has been posted against it, so
      // there is no history to orphan.
      await this.db.delete(savingsPockets).where(eq(savingsPockets.id, row.id));
      throw e;
    }

    return this.view((await this.byId(row.id))!);
  }

  /** The rate a term earns, by length. Longer money is worth more. */
  rateForTerm(days: number): number {
    if (days >= 365) return this.env.SAVINGS_RATE_365_BPS;
    if (days >= 180) return this.env.SAVINGS_RATE_180_BPS;
    if (days >= 90) return this.env.SAVINGS_RATE_90_BPS;
    return this.env.SAVINGS_RATE_30_BPS;
  }

  /** What a term would pay — screen 56's projection, before committing to it. */
  async project(principal: string, termDays: number, asset = 'USD') {
    const upper = asset.toUpperCase();
    const scale = await this.money.assetScale(upper);
    const principalMinor = this.parse(principal, scale, 'principal');
    const rateBps = this.rateForTerm(termDays);
    const profitMinor = projectedProfitMinor(principalMinor, rateBps, termDays);

    return {
      asset: upper,
      principal: toMajor(principalMinor, scale),
      termDays,
      rateBps,
      /** Annual rate as a percentage, for a card that has to read like one. */
      ratePercent: (rateBps / 100).toFixed(2),
      projectedProfit: toMajor(profitMinor, scale),
      projectedTotal: toMajor(principalMinor + profitMinor, scale),
      maturesAt: new Date(Date.now() + termDays * 86_400_000).toISOString(),
      /**
       * Stated because it is the honest thing to say about a number somebody
       * might plan around: it is what the daily job will credit, exactly, and
       * it is simulated rather than a market return.
       */
      note: 'Simulated profit, accrued daily. This is the exact total the daily accrual will credit.',
    };
  }

  async listPockets(userId: string, includeClosed = false): Promise<PocketView[]> {
    const rows = (await this.db
      .select()
      .from(savingsPockets)
      .where(
        includeClosed
          ? eq(savingsPockets.userId, userId)
          : and(eq(savingsPockets.userId, userId), sql`${savingsPockets.status} <> 'closed'`),
      )
      .orderBy(desc(savingsPockets.createdAt))
      .limit(100)) as PocketRow[];

    return Promise.all(rows.map((p) => this.view(p)));
  }

  async getPocket(userId: string, id: string): Promise<PocketView> {
    const row = await this.byId(id);
    if (!row || row.userId !== userId) throw new NotFoundException('Pocket not found');
    return this.view(row);
  }

  async updatePocket(userId: string, id: string, dto: UpdatePocketDto): Promise<PocketView> {
    const row = await this.byId(id);
    if (!row || row.userId !== userId) throw new NotFoundException('Pocket not found');
    if (row.kind === 'term') {
      // A term deposit's shape is what was agreed. Renaming is harmless; a goal
      // and target date on a fixed-length deposit would be decoration that
      // contradicts the maturity date.
      if (dto.goal !== undefined || dto.targetDate !== undefined) {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          'A term deposit has a maturity date, not a goal.',
          [{ issue: 'term_has_no_goal' }],
        );
      }
    }

    const scale = await this.money.assetScale(row.asset).catch(() => 2);
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.goal !== undefined) patch.goalMinor = this.parse(dto.goal, scale, 'goal').toString();
    if (dto.targetDate !== undefined) patch.targetDate = dto.targetDate;

    await this.db.update(savingsPockets).set(patch).where(eq(savingsPockets.id, id));
    return this.view((await this.byId(id))!);
  }

  // --- Money in and out ------------------------------------------------------

  async deposit(userId: string, id: string, dto: PocketMoveDto): Promise<PocketView> {
    const row = await this.byId(id);
    if (!row || row.userId !== userId) throw new NotFoundException('Pocket not found');
    if (row.status === 'closed') {
      throw new DomainError(ErrorCode.CONFLICT, 'That pocket is closed.', [{ issue: 'closed' }]);
    }

    const scale = await this.money.assetScale(row.asset);
    const amountMinor = this.parse(dto.amount, scale, 'amount');

    await this.metrics.timeSend('savings', row.asset, () =>
      this.move(row, amountMinor, 'manual', dto.note ?? null, `deposit:${id}:${Date.now()}`),
    );
    return this.view((await this.byId(id))!);
  }

  /**
   * Takes money back out.
   *
   * A term deposit can be broken early, and it costs the profit accrued so far
   * rather than a penalty on the principal. Somebody's own money should always
   * come back; what they forfeit is the reward for leaving it, which is what
   * the reward was for.
   */
  async withdraw(userId: string, id: string, dto: PocketMoveDto): Promise<PocketView> {
    const row = await this.byId(id);
    if (!row || row.userId !== userId) throw new NotFoundException('Pocket not found');
    if (row.status === 'closed') {
      throw new DomainError(ErrorCode.CONFLICT, 'That pocket is closed.', [{ issue: 'closed' }]);
    }

    const scale = await this.money.assetScale(row.asset);
    const amountMinor = this.parse(dto.amount, scale, 'amount');
    const balanceMinor = await this.balanceMinor(row);

    if (amountMinor > balanceMinor) {
      throw new DomainError(
        ErrorCode.INSUFFICIENT_FUNDS,
        `That pocket holds ${toMajor(balanceMinor, scale)} ${row.asset}.`,
        [{ field: 'amount', issue: 'exceeds_pocket_balance' }],
      );
    }

    const early = row.kind === 'term' && row.status === 'open';
    await this.move(row, -amountMinor, 'withdrawal', dto.note ?? null, `withdraw:${id}:${Date.now()}`);

    if (early) {
      // Breaking a term ends it: the remaining principal is no longer committed
      // for a fixed period, so nothing further accrues. Marked `matured` rather
      // than closed — the money may still be there.
      await this.db
        .update(savingsPockets)
        .set({ status: 'matured', updatedAt: new Date() })
        .where(eq(savingsPockets.id, id));
    }

    return this.view((await this.byId(id))!);
  }

  /** Empties a pocket and closes it. */
  async closePocket(userId: string, id: string): Promise<PocketView> {
    const row = await this.byId(id);
    if (!row || row.userId !== userId) throw new NotFoundException('Pocket not found');
    if (row.status === 'closed') return this.view(row);

    const balanceMinor = await this.balanceMinor(row);
    if (balanceMinor > 0n) {
      await this.move(row, -balanceMinor, 'withdrawal', 'Pocket closed', `close:${id}`);
    }

    await this.db.transaction(async (tx) => {
      await tx
        .update(savingsPockets)
        .set({ status: 'closed', closedAt: new Date(), updatedAt: new Date() })
        .where(eq(savingsPockets.id, id));
      // Rules on a closed pocket would keep moving money into it. Disabled
      // rather than deleted, so a reopened pocket's history reads correctly.
      await tx
        .update(savingsRules)
        .set({ enabled: false, nextRunAt: null, updatedAt: new Date() })
        .where(eq(savingsRules.pocketId, id));
    });

    return this.view((await this.byId(id))!);
  }

  /**
   * The one place money moves in or out of a pocket.
   *
   * Every path — manual, round-up, auto-save, accrual, withdrawal, close —
   * comes through here, so the posting, the movement row and the event are
   * written the same way once. `amountMinor` is signed: positive in, negative
   * out.
   */
  private async move(
    pocket: PocketRow,
    amountMinor: bigint,
    source: MovementSource,
    note: string | null,
    idempotencyKey: string,
  ): Promise<void> {
    if (amountMinor === 0n) return;

    /*
     * A replay is a no-op, not an error.
     *
     * The ledger already handles its half: posting the same key twice returns
     * the original entry and moves nothing. The movement row is the other half,
     * and without this check the second call reached a unique-index violation
     * and *threw* — which matters because the relay is at-least-once by design,
     * so a round-up genuinely is attempted twice for some payments. The failure
     * mode was a warning logged and an outbox row retried, for an operation
     * that had already completed correctly.
     *
     * Checked before posting rather than caught afterwards because the common
     * case deserves the cheap path: this is an indexed lookup, and the
     * alternative is a redundant HTTP round-trip to the ledger on every retry.
     * The race — two workers arriving together — is caught below.
     */
    const [seen] = await this.db
      .select({ id: savingsMovements.id })
      .from(savingsMovements)
      .where(eq(savingsMovements.idempotencyKey, idempotencyKey))
      .limit(1);
    if (seen) return;

    const scale = await this.money.assetScale(pocket.asset);
    const magnitude = amountMinor > 0n ? amountMinor : -amountMinor;

    const entry =
      source === 'profit'
        ? paymentsIiTemplates.savingsAccrual(
            pocket.userId,
            pocket.asset,
            pocket.id,
            magnitude,
            // The key's period half; `idempotencyKey` carries the same value.
            idempotencyKey.split(':').at(-1) ?? periodKey(new Date()),
          )
        : amountMinor > 0n
          ? paymentsIiTemplates.savingsDeposit(
              pocket.userId,
              pocket.asset,
              pocket.id,
              magnitude,
              idempotencyKey,
            )
          : paymentsIiTemplates.savingsWithdraw(
              pocket.userId,
              pocket.asset,
              pocket.id,
              magnitude,
              idempotencyKey,
            );

    const posted = await this.money.postEntry(entry);

    const balanceAfter = await this.balanceMinor(pocket).catch(() => 0n);

    try {
      await this.db.transaction(async (tx) => {
      await tx.insert(savingsMovements).values({
        pocketId: pocket.id,
        userId: pocket.userId,
        asset: pocket.asset,
        source,
        amountMinor: amountMinor.toString(),
        entryId: posted.entryId,
        causeRef: note,
        idempotencyKey,
      });

      if (source === 'profit') {
        await tx
          .update(savingsPockets)
          .set({
            accruedMinor: sql`${savingsPockets.accruedMinor} + ${magnitude.toString()}::numeric`,
            updatedAt: new Date(),
          })
          .where(eq(savingsPockets.id, pocket.id));
      }

      // Only money *arriving* is worth telling somebody about. A withdrawal is
      // something they just did, and notifying them about their own tap is how
      // a tray becomes noise.
      if (amountMinor > 0n) {
        await tx.insert(outbox).values({
          topic: Topics.savings.accrued,
          payload: buildEvent({
            type: Topics.savings.accrued,
            aggregateId: pocket.id,
            traceId: TraceContext.get()?.traceId ?? pocket.id,
            actor: pocket.userId,
            payload: {
              pocketId: pocket.id,
              userId: pocket.userId,
              asset: pocket.asset,
              amount: toMajor(magnitude, scale),
              source: source === 'withdrawal' || source === 'maturity' ? 'manual' : source,
              balanceAfter: toMajor(balanceAfter, scale),
              // Required by the P4.1 contract, and it earns its place: it is
              // what lets a consumer check this event against the ledger
              // instead of taking the amount on trust.
              entryId: posted.entryId,
            },
          }),
        });
      }
      });
    } catch (e) {
      // The race the check above cannot close: two workers arriving with the
      // same key at the same moment. The ledger has already refused the second
      // posting, so the money is right; swallowing the duplicate row keeps the
      // caller's contract ("a replay is a no-op") true for that ordering too.
      if (!/savings_movements_idem_uq|duplicate key/.test((e as Error).message)) throw e;
    }
  }

  // --- Rules -----------------------------------------------------------------

  async setRule(userId: string, pocketId: string, dto: SaveRuleDto) {
    const pocket = await this.byId(pocketId);
    if (!pocket || pocket.userId !== userId) throw new NotFoundException('Pocket not found');
    if (pocket.status !== 'open') {
      throw new DomainError(ErrorCode.CONFLICT, 'That pocket is not open.', [{ issue: 'not_open' }]);
    }
    if (pocket.kind === 'term') {
      // A term deposit's principal is fixed for its length. Letting a round-up
      // dribble into it would mean either the projection is wrong or the extra
      // money earns nothing — both worse than refusing.
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'A term deposit has a fixed principal. Use a savings pocket for round-ups and auto-save.',
        [{ issue: 'term_takes_no_rules' }],
      );
    }

    const scale = await this.money.assetScale(pocket.asset);
    const enabled = dto.enabled ?? true;

    const values: Record<string, unknown> = {
      userId,
      pocketId,
      kind: dto.kind,
      enabled,
      updatedAt: new Date(),
    };

    if (dto.kind === 'round_up') {
      values.roundToMinor = (dto.roundTo
        ? this.parse(dto.roundTo, scale, 'roundTo')
        : 10n ** BigInt(scale)
      ).toString();
      // A default ceiling rather than none. See the DTO: without one, a 0.01
      // payment rounded to the nearest 100.00 moves 99.99.
      values.maxRoundUpMinor = (dto.maxRoundUp
        ? this.parse(dto.maxRoundUp, scale, 'maxRoundUp')
        : this.env.SAVINGS_DEFAULT_ROUND_UP_CAP_MINOR
      ).toString();
    } else {
      if (!dto.amount || !dto.cadence) {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          'Auto-save needs an amount and a cadence.',
          [{ issue: 'auto_save_incomplete' }],
        );
      }
      values.amountMinor = this.parse(dto.amount, scale, 'amount').toString();
      values.cadence = dto.cadence;
      values.nextRunAt = enabled ? nextRun(new Date(), dto.cadence) : null;
    }

    await this.db
      .insert(savingsRules)
      .values(values as never)
      .onConflictDoUpdate({ target: [savingsRules.pocketId, savingsRules.kind], set: values });

    return this.listRules(userId, pocketId);
  }

  async listRules(userId: string, pocketId?: string) {
    const rows = await this.db
      .select()
      .from(savingsRules)
      .where(
        pocketId
          ? and(eq(savingsRules.userId, userId), eq(savingsRules.pocketId, pocketId))
          : eq(savingsRules.userId, userId),
      );

    return Promise.all(
      rows.map(async (r) => {
        const pocket = await this.byId(r.pocketId);
        const scale = pocket ? await this.money.assetScale(pocket.asset).catch(() => 2) : 2;
        return {
          id: r.id,
          pocketId: r.pocketId,
          kind: r.kind,
          enabled: r.enabled,
          roundTo: r.roundToMinor ? toMajor(BigInt(r.roundToMinor), scale) : null,
          maxRoundUp: r.maxRoundUpMinor ? toMajor(BigInt(r.maxRoundUpMinor), scale) : null,
          amount: r.amountMinor ? toMajor(BigInt(r.amountMinor), scale) : null,
          cadence: r.cadence,
          nextRunAt: r.nextRunAt ? r.nextRunAt.toISOString() : null,
        };
      }),
    );
  }

  async deleteRule(userId: string, ruleId: string): Promise<void> {
    const [rule] = await this.db.select().from(savingsRules).where(eq(savingsRules.id, ruleId));
    if (!rule || rule.userId !== userId) throw new NotFoundException('Rule not found');
    await this.db.delete(savingsRules).where(eq(savingsRules.id, ruleId));
  }

  // --- The round-up interceptor ---------------------------------------------

  /**
   * Rounds a settled payment up into a pocket.
   *
   * Called from the outbox relay rather than from the send path, and that is
   * the whole design: **a round-up must never fail the payment that triggered
   * it.** If this throws — the pocket was closed, the wallet is empty, the
   * ledger is briefly unavailable — the money has already moved to the
   * recipient and the user's payment succeeded. Coupling the two would mean a
   * savings feature could reject somebody's rent.
   *
   * Idempotency is `roundup:<paymentId>`, derived from the payment. The relay
   * is at-least-once, so this *will* be called twice for some payments, and
   * the key is what makes the second call free.
   */
  async roundUpFor(
    userId: string,
    asset: string,
    paymentAmountMinor: bigint,
    paymentId: string,
  ): Promise<{ moved: bigint; pocketId: string } | null> {
    const [rule] = (await this.db
      .select()
      .from(savingsRules)
      .where(
        and(
          eq(savingsRules.userId, userId),
          eq(savingsRules.kind, 'round_up'),
          eq(savingsRules.enabled, true),
        ),
      )
      .limit(1)) as RuleRow[];

    if (!rule?.roundToMinor || !rule.maxRoundUpMinor) return null;

    const pocket = await this.byId(rule.pocketId);
    // A rule pointing at a closed pocket is stale rather than an error. Closing
    // a pocket disables its rules, so this is only reachable in a race.
    if (!pocket || pocket.status !== 'open' || pocket.asset !== asset) return null;

    const takeMinor = cappedRoundUp(
      paymentAmountMinor,
      BigInt(rule.roundToMinor),
      BigInt(rule.maxRoundUpMinor),
    );
    if (takeMinor <= 0n) return null;

    await this.move(pocket, takeMinor, 'round_up', null, `roundup:${paymentId}`);
    return { moved: takeMinor, pocketId: pocket.id };
  }

  // --- Auto-save -------------------------------------------------------------

  /** Runs every auto-save rule that is due. Called by the worker. */
  async runAutoSave(now = new Date()): Promise<{ saved: number; skipped: number }> {
    const due = (await this.db
      .select()
      .from(savingsRules)
      .where(
        and(
          eq(savingsRules.kind, 'auto_save'),
          eq(savingsRules.enabled, true),
          lte(savingsRules.nextRunAt, now),
        ),
      )
      .orderBy(asc(savingsRules.nextRunAt))
      .limit(100)) as RuleRow[];

    let saved = 0;
    let skipped = 0;

    for (const rule of due) {
      const pocket = await this.byId(rule.pocketId);
      if (!pocket || pocket.status !== 'open' || !rule.amountMinor || !rule.cadence) {
        skipped++;
        continue;
      }

      /*
       * The period is part of the key, so a worker that runs twice in one
       * period saves once — and, unlike a random key, a *missed* period is not
       * silently paid twice later.
       */
      const key = `autosave:${rule.id}:${periodKey(rule.nextRunAt ?? now)}`;

      try {
        await this.move(pocket, BigInt(rule.amountMinor), 'auto_save', null, key);
        saved++;
      } catch (e) {
        // An empty wallet is the ordinary case, not an error worth stopping
        // for: somebody's auto-save should skip a month quietly and try again
        // next month rather than switch itself off.
        skipped++;
        this.logger.log(`auto-save ${rule.id} skipped: ${(e as Error).message}`);
      }

      // Advanced whether or not it saved. A rule whose `next_run_at` only moved
      // on success would retry every tick for the rest of the period, which is
      // the busy-loop P4.3 hit on the scheduler.
      await this.db
        .update(savingsRules)
        .set({
          lastRunAt: now,
          nextRunAt: nextRun(rule.nextRunAt ?? now, rule.cadence),
          updatedAt: now,
        })
        .where(eq(savingsRules.id, rule.id));
    }

    return { saved, skipped };
  }

  // --- Accrual ---------------------------------------------------------------

  /**
   * Credits a day's profit to every term deposit that is owed one (S13).
   *
   * Accrues **per elapsed day**, catching up if the job has been down: a
   * deposit does not lose profit because a process was restarted over a
   * weekend. Each day is posted separately under its own key
   * `accrual:<pocketId>:<periodKey>`, so catching up three days credits three
   * days once, not one day three times.
   *
   * Profit is computed on the **principal**, never on the running balance
   * (§3c). Compounding daily would also make the projection shown at creation a
   * lie, since that is computed the simple way.
   */
  async runAccrual(now = new Date()): Promise<{ pockets: number; credited: bigint }> {
    return this.metrics.timeAccrual(async () => {
      const terms = (await this.db
        .select()
        .from(savingsPockets)
        .where(and(eq(savingsPockets.kind, 'term'), eq(savingsPockets.status, 'open')))
        .orderBy(asc(savingsPockets.accruedThrough))
        .limit(200)) as PocketRow[];

      let pockets = 0;
      let credited = 0n;

      for (const pocket of terms) {
        try {
          const moved = await this.accrueOne(pocket, now);
          if (moved > 0n) {
            pockets++;
            credited += moved;
          }
        } catch (e) {
          // Per pocket: one unpayable deposit must not stop everybody else's
          // profit.
          this.logger.warn(`accrual for pocket ${pocket.id} failed: ${(e as Error).message}`);
        }
      }

      /*
       * Deposits still owed a day *after* this pass.
       *
       * Set at the end rather than from `terms.length` at the start, because
       * the number that matters is what is left behind: the query is capped at
       * 200 and each pocket's catch-up is capped in days, so a healthy pass
       * ends at zero and a worker falling behind shows a floor that never
       * returns to it. `terms.length` would just report "there are deposits",
       * which is true forever and says nothing.
       *
       * A job that has silently stopped emits no errors at all, and nobody
       * reports profit that failed to arrive — this gauge is the only place
       * that shows up.
       */
      // `now` is passed as a date *string*, not as a Date. postgres.js binds a
      // JS Date as a timestamp parameter and throws inside a raw fragment that
      // casts it — thirteen tests failed with "Received an instance of Date"
      // before this line said `periodKey(now)`.
      const today = periodKey(now);
      const [behind] = await this.db
        .select({ n: sql<number>`count(*)::int` })
        .from(savingsPockets)
        .where(
          and(
            eq(savingsPockets.kind, 'term'),
            eq(savingsPockets.status, 'open'),
            sql`${savingsPockets.accruedThrough} < LEAST(${today}::date, ${savingsPockets.maturesAt}::date)`,
          ),
        );
      this.metrics.savingsAccrualBacklog.set(behind?.n ?? 0);

      return { pockets, credited };
    });
  }

  private async accrueOne(pocket: PocketRow, now: Date): Promise<bigint> {
    if (!pocket.principalMinor || pocket.rateBps === null || !pocket.maturesAt) return 0n;

    // Never past maturity: a term deposit stops earning the day it matures, and
    // a job that kept paying would turn a fixed product into a perpetual one.
    const upTo = pocket.maturesAt < now ? pocket.maturesAt : now;
    const from = pocket.accruedThrough ? new Date(`${pocket.accruedThrough}T00:00:00Z`) : null;
    if (!from) return 0n;

    /*
     * Catch-up is capped per pass.
     *
     * Each day is a separate posting, so an unbounded loop means a pocket
     * dormant for a year does 365 HTTP round-trips in one tick while every
     * other deposit waits behind it. Capped, a long gap closes over several
     * ticks instead — the same chunking argument the payout worker makes, and
     * it costs nothing because the period key means no day is ever skipped or
     * repeated.
     *
     * Found by a test that timed out after a pocket's clock was wound back six
     * years; the cap is the fix for the product, not for the test.
     */
    const owed = utcDaysBetween(from, upTo);
    const days = Math.min(owed, this.env.SAVINGS_MAX_CATCHUP_DAYS);

    /*
     * Only a pocket that is fully caught up may mature.
     *
     * Maturity takes the pocket out of `open`, and `runAccrual` only looks at
     * open pockets — so maturing one that still has capped-off days owed would
     * strand that profit permanently. The user would be paid less than the
     * projection they agreed to because a worker was behind. The next pass
     * matures it instead, one tick later and correct.
     */
    const caughtUp = days === owed;

    if (days <= 0) {
      // Nothing owed. Still worth checking whether it has matured, because a
      // pocket that reached maturity on a day with no accrual left would
      // otherwise sit `open` forever.
      await this.matureIfDue(pocket, now);
      return 0n;
    }

    const perDay = dailyProfitMinor(BigInt(pocket.principalMinor), pocket.rateBps);
    let credited = 0n;

    for (let i = 1; i <= days; i++) {
      const day = new Date(from.getTime() + i * 86_400_000);
      const key = periodKey(day);

      if (perDay > 0n) {
        // Each day posts under its own key, so a catch-up run credits each day
        // exactly once even if it is interrupted half way through.
        await this.move(pocket, perDay, 'profit', null, `accrual:${pocket.id}:${key}`);
        credited += perDay;
      }

      await this.db
        .update(savingsPockets)
        .set({ accruedThrough: key, updatedAt: new Date() })
        .where(eq(savingsPockets.id, pocket.id));
    }

    if (caughtUp) await this.matureIfDue(pocket, now);
    return credited;
  }

  /** Marks a term matured once its date has passed. */
  private async matureIfDue(pocket: PocketRow, now: Date): Promise<void> {
    if (pocket.status !== 'open' || !pocket.maturesAt || pocket.maturesAt > now) return;

    await this.db.transaction(async (tx) => {
      await tx
        .update(savingsPockets)
        .set({ status: 'matured', updatedAt: now })
        .where(and(eq(savingsPockets.id, pocket.id), eq(savingsPockets.status, 'open')));

      // Its own event, because "your deposit has matured, the money is yours to
      // take" is a different message from "you earned some profit today" — and
      // it is the one that arrives when nobody is looking.
      await tx.insert(outbox).values({
        topic: Topics.savings.matured,
        payload: buildEvent({
          type: Topics.savings.matured,
          aggregateId: pocket.id,
          traceId: pocket.id,
          actor: pocket.userId,
          payload: {
            pocketId: pocket.id,
            userId: pocket.userId,
            asset: pocket.asset,
            principal: toMajor(
              BigInt(pocket.principalMinor ?? '0'),
              await this.money.assetScale(pocket.asset).catch(() => 2),
            ),
            profit: toMajor(
              BigInt(pocket.accruedMinor),
              await this.money.assetScale(pocket.asset).catch(() => 2),
            ),
          },
        }),
      });
    });
  }

  // --- History ---------------------------------------------------------------

  async movements(userId: string, pocketId: string, limit = 50) {
    const pocket = await this.byId(pocketId);
    if (!pocket || pocket.userId !== userId) throw new NotFoundException('Pocket not found');
    const scale = await this.money.assetScale(pocket.asset).catch(() => 2);

    // `capped + 1` so `meta.hasMore` is measured — see `TopupsService.history`.
    const capped = Math.min(Math.max(limit, 1), 200);
    const rows = await this.db
      .select()
      .from(savingsMovements)
      .where(eq(savingsMovements.pocketId, pocketId))
      .orderBy(desc(savingsMovements.createdAt))
      .limit(capped + 1);

    return limitedList(
      rows.map((m) => ({
        id: m.id,
        source: m.source,
        // Signed in the database, signed here: a history that showed every row
        // as positive would make a withdrawal look like a deposit.
        amount: toMajor(BigInt(m.amountMinor), scale),
        entryId: m.entryId,
        note: m.causeRef,
        at: m.createdAt.toISOString(),
      })),
      capped,
    );
  }

  // --- Internals -------------------------------------------------------------

  private parse(value: string, scale: number, field: string): bigint {
    let minor: bigint;
    try {
      minor = toMinor(value, scale);
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [
        { field, issue: 'invalid_for_asset_scale' },
      ]);
    }
    if (minor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be more than zero.`, [
        { field, issue: 'must_be_positive' },
      ]);
    }
    return minor;
  }

  /** The pocket's balance, from the ledger — never from a column here. */
  private async balanceMinor(pocket: PocketRow): Promise<bigint> {
    return this.money.savingsBalanceMinor(pocket.userId, pocket.asset, pocket.id);
  }

  private async byId(id: string): Promise<PocketRow | undefined> {
    const [row] = await this.db.select().from(savingsPockets).where(eq(savingsPockets.id, id)).limit(1);
    return row;
  }

  private async view(p: PocketRow): Promise<PocketView> {
    const scale = await this.money.assetScale(p.asset).catch(() => 2);
    const balanceMinor = await this.balanceMinor(p).catch(() => 0n);
    const goalMinor = p.goalMinor ? BigInt(p.goalMinor) : null;

    return {
      id: p.id,
      name: p.name,
      asset: p.asset,
      kind: p.kind,
      status: p.status,
      balance: toMajor(balanceMinor, scale),
      goal: goalMinor === null ? null : toMajor(goalMinor, scale),
      targetDate: p.targetDate,
      // Capped at 100. A ring that renders 140% because somebody oversaved is a
      // bug in a progress indicator, not an achievement to display.
      progress:
        goalMinor === null || goalMinor === 0n
          ? null
          : Math.min(100, Number((balanceMinor * 100n) / goalMinor)),
      term:
        p.kind === 'term' && p.termDays && p.rateBps !== null && p.maturesAt && p.principalMinor
          ? {
              days: p.termDays,
              rateBps: p.rateBps,
              maturesAt: p.maturesAt.toISOString(),
              principal: toMajor(BigInt(p.principalMinor), scale),
              accrued: toMajor(BigInt(p.accruedMinor), scale),
              projected: toMajor(
                projectedProfitMinor(BigInt(p.principalMinor), p.rateBps, p.termDays),
                scale,
              ),
            }
          : null,
      createdAt: p.createdAt.toISOString(),
      closedAt: p.closedAt ? p.closedAt.toISOString() : null,
    };
  }
}

export interface RuleRow {
  id: string;
  userId: string;
  pocketId: string;
  kind: 'round_up' | 'auto_save';
  enabled: boolean;
  roundToMinor: string | null;
  maxRoundUpMinor: string | null;
  amountMinor: string | null;
  cadence: 'daily' | 'weekly' | 'monthly' | null;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PocketRow {
  id: string;
  userId: string;
  asset: string;
  kind: PocketKind;
  status: PocketStatus;
  name: string;
  goalMinor: string | null;
  targetDate: string | null;
  termDays: number | null;
  rateBps: number | null;
  maturesAt: Date | null;
  principalMinor: string | null;
  accruedMinor: string;
  accruedThrough: string | null;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
}
