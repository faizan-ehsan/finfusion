import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { engagementTemplates } from '@finfusion/ledger-kit';
import { DB, type EngagementDb } from '../db/db.module.js';
import { agentTransactions, type AgentRow, type AgentTxRow } from '../db/schema.js';
import { loadEngagementEnv, type EngagementEnv } from '../config/env.js';
import { KycClient, tierAtLeast } from '../clients/kyc.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { PaymentsClient } from '../clients/payments.client.js';
import { MobileMoneyGateway } from './mobile-money.gateway.js';
import { EngagementMetrics } from '../metrics/engagement.metrics.js';
import { hashCode, hashesMatch, randomDigits } from '../crypto/secrets.js';
import { bpsOf, toPaisa, toRupees } from '../common/money.js';
import { text } from '../common/query.js';
import { audit } from '../audit/audit.js';
import { AgentsService } from './agents.service.js';
import { CODE_RULES, agentTxView, maskName, type AgentTxView } from './views.js';
import { enqueueCashCompleted, enqueueSettled } from './cash-events.js';

export type CashKind = 'cash_in' | 'cash_out';

/** A cash operation as the agent's screen shows it, plus whether the customer's code went out. */
export type CashOpView = AgentTxView & { codeSent?: boolean };

/** Pakistan Standard Time is UTC+5 all year (no daylight saving). */
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight in Pakistan at or before `now` — where "per customer per day" (ADR-019 §2) begins. */
export function pktDayStart(now: Date): Date {
  return new Date(Math.floor((now.getTime() + PKT_OFFSET_MS) / DAY_MS) * DAY_MS - PKT_OFFSET_MS);
}

/** S31: what FinFusion pays the agent on a cash-in. */
export function cashInCommission(amount: bigint, env: Pick<EngagementEnv, 'AGENT_CASHIN_COMMISSION_BPS'>): bigint {
  return bpsOf(amount, env.AGENT_CASHIN_COMMISSION_BPS);
}

/**
 * S32: the cash-out fee and its three-way split. The fee is 1.5% but never
 * under Rs 15; the agent's 60% and the super-agent's 10% are each rounded half
 * up, and FinFusion's part is what is left — so the parts always add up to the
 * fee exactly, and an agent outside a network does not earn the super-agent's
 * share (ADR-019 §3).
 */
export function cashOutSplit(
  amount: bigint,
  hasSuperAgent: boolean,
  env: Pick<EngagementEnv, 'AGENT_CASHOUT_FEE_BPS' | 'AGENT_CASHOUT_MIN_FEE_MINOR' | 'AGENT_CASHOUT_AGENT_SHARE_BPS' | 'AGENT_CASHOUT_SUPER_SHARE_BPS'>,
): { fee: bigint; agentShare: bigint; superShare: bigint; platform: bigint } {
  const pct = bpsOf(amount, env.AGENT_CASHOUT_FEE_BPS);
  const min = BigInt(env.AGENT_CASHOUT_MIN_FEE_MINOR);
  const fee = pct > min ? pct : min;
  const agentShare = bpsOf(fee, env.AGENT_CASHOUT_AGENT_SHARE_BPS);
  const superShare = hasSuperAgent ? bpsOf(fee, env.AGENT_CASHOUT_SUPER_SHARE_BPS) : 0n;
  return { fee, agentShare, superShare, platform: fee - agentShare - superShare };
}

const KIND_WORD: Record<CashKind, string> = { cash_in: 'cash-in', cash_out: 'cash-out' };

/**
 * Cash at an agent (M07, P7.2) — the JazzCash/Easypaisa counter.
 *
 * ## The state machine
 *
 * ```
 *   start ──► awaiting_otp ──(right code)──► pending ──(ledger)──► posted
 *                 │   │                         │
 *                 │   └─(5 wrong codes / agent cancels)─► canceled
 *                 └─(5 minutes)─► expired       └─(refused)──► failed
 * ```
 *
 * The agent types the customer's phone or @tag and the amount. The customer's
 * phone receives a six-digit code; they read it to the agent; nothing moves
 * until it matches (ADR-019 §3). The code is stored only as a hash salted with
 * the operation's id, so it is good for this operation at this agent, for five
 * minutes and five tries, and nothing else.
 *
 * A **cash-out** is the customer's money leaving their wallet, so before it
 * posts, payments checks it against their tier limits — amount and fee
 * together, as for every other outgoing movement (ADR-010) — and records it
 * pending. Only then does the row move to `pending`, so a row the job finds
 * `pending` has always been through the limits.
 *
 * ## Telling payments
 *
 * The customer's feed lives in payments. After the ledger posts, payments is
 * told (cash-in recorded; cash-out completed); if it cannot be reached, the
 * row's `feed_recorded_at` stays empty and the job tells it later. A cash-out
 * that ends any other way is told to fail, so a pending hold never outlives
 * the operation it was for.
 */
@Injectable()
export class CashService {
  private readonly logger = new Logger(CashService.name);
  private readonly env = loadEngagementEnv();

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly agents: AgentsService,
    private readonly kyc: KycClient,
    private readonly profile: ProfileClient,
    private readonly payments: PaymentsClient,
    private readonly gateway: MobileMoneyGateway,
    @Optional() private readonly metrics?: EngagementMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Looking a customer up ---------------------------------------------------

  /** `GET /agents/customers/lookup` — "Is this you?" before the amount: a masked name, and whether they can be served. */
  async lookup(userId: string, handleRaw: unknown): Promise<{ customerLabel: string; eligible: boolean; reason: string | null }> {
    const me = await this.agents.activeAgentOf(userId);
    const handle = text(handleRaw, 'customer', 120, { min: 2 })!;
    const customer = await this.profile.resolve(handle);
    if (customer.userId === me.ownerUserId) return { customerLabel: maskName(customer.displayName), eligible: false, reason: 'self' };
    const tier = await this.kyc.tierOf(customer.userId);
    const eligible = tierAtLeast(tier, 'tier1');
    return { customerLabel: maskName(customer.displayName), eligible, reason: eligible ? null : 'customer_kyc_required' };
  }

  // --- Starting an operation ---------------------------------------------------

  /**
   * `POST /agents/cashin` and `/agents/cashout` — check what can be checked
   * before the customer is asked anything, record the operation waiting for
   * their code, and send it.
   */
  async start(userId: string, kind: CashKind, input: { customer?: unknown; amount?: unknown }): Promise<CashOpView> {
    const me = await this.agents.activeAgentOf(userId);
    const amount = toPaisa(input.amount);
    if (amount <= 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'amount must be more than zero', [{ field: 'amount', issue: 'too_small' }]);
    const perOp = BigInt(this.env.AGENT_MAX_PER_OPERATION_MINOR);
    if (amount > perOp) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, `A ${KIND_WORD[kind]} can be at most Rs ${toRupees(perOp)}.`, [
        { field: 'amount', issue: 'per_operation_limit' },
      ]);
    }
    const handle = text(input.customer, 'customer', 120, { min: 2 })!;
    const customer = await this.profile.resolve(handle);
    if (customer.userId === me.ownerUserId) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'You cannot serve yourself at your own counter.', [{ field: 'customer', issue: 'self' }]);
    }
    // Read live: the customer has no token here, and a downgrade must count at once.
    const tier = await this.kyc.tierOf(customer.userId);
    if (!tierAtLeast(tier, 'tier1')) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'This customer must verify their identity (KYC) before using cash at an agent.', [
        { field: 'customer', issue: 'customer_kyc_required' },
      ]);
    }

    let fee = 0n;
    let commission = 0n;
    let superAgentId: string | null = null;
    let superShare = 0n;
    if (kind === 'cash_in') {
      commission = cashInCommission(amount, this.env);
      // The ledger decides in the end (I4); asking first saves the customer a
      // code for a cash-in the float could never cover.
      const { floatMinor } = await this.agents.balances(me.id);
      if (floatMinor < amount) {
        throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, `Your float is Rs ${toRupees(floatMinor)}, too low for this cash-in. Top it up first.`, [
          { field: 'amount', issue: 'insufficient_float' },
        ]);
      }
    } else {
      const parent = me.parentAgentId ? await this.agents.rowById(me.parentAgentId) : null;
      const hasSuper = parent?.kind === 'super_agent';
      const split = cashOutSplit(amount, hasSuper, this.env);
      fee = split.fee;
      commission = split.agentShare;
      superAgentId = hasSuper ? parent.id : null;
      superShare = split.superShare;
    }

    const id = randomUUID();
    const code = randomDigits(6);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.env.AGENT_OTP_TTL_SECONDS * 1000);
    const daily = BigInt(this.env.AGENT_DAILY_PER_CUSTOMER_MINOR);
    const row = await this.db.transaction(async (tx) => {
      // One customer, one direction, one at a time: two agents starting a
      // cash-out for the same person at once cannot both fit under a limit
      // only one fits.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agent-cash:${customer.userId}:${kind}`}))`);
      const [used] = (await tx.execute(sql`
        SELECT coalesce(sum(amount_minor), 0)::text AS used
        FROM engagement.agent_transactions
        WHERE customer_user_id = ${customer.userId}::uuid AND kind = ${kind}
          AND status IN ('awaiting_otp', 'pending', 'posted') AND created_at >= ${pktDayStart(now).toISOString()}::timestamptz
      `)) as unknown as Array<{ used: string }>;
      const usedMinor = BigInt(used?.used ?? '0');
      if (usedMinor + amount > daily) {
        const left = daily > usedMinor ? daily - usedMinor : 0n;
        throw new DomainError(
          ErrorCode.LIMIT_EXCEEDED,
          `A customer can ${kind === 'cash_in' ? 'deposit' : 'withdraw'} at most Rs ${toRupees(daily)} a day at agents; Rs ${toRupees(left)} is left today.`,
          [{ field: 'amount', issue: 'daily_customer_limit' }],
        );
      }
      const [inserted] = await tx
        .insert(agentTransactions)
        .values({
          id,
          agentId: me.id,
          kind,
          status: 'awaiting_otp',
          amountMinor: amount.toString(),
          feeMinor: fee.toString(),
          commissionMinor: commission.toString(),
          superAgentId,
          superCommissionMinor: superShare.toString(),
          customerUserId: customer.userId,
          customerLabel: maskName(customer.displayName),
          createdBy: userId,
          otpHash: hashCode(code, id),
          otpExpiresAt: expiresAt,
          otpSends: 1,
        })
        .returning();
      await audit(tx, { kind: 'agent', id: me.id }, { kind: 'user', id: userId }, `agent.${kind}_started`, {
        agentTxId: id,
        customerUserId: customer.userId,
        amount: toRupees(amount),
      });
      return inserted;
    });
    const codeSent = await this.sendCode(me, row, code);
    return { ...agentTxView(row, me.id), codeSent };
  }

  // --- The customer's code -----------------------------------------------------

  /**
   * `POST /agents/cash/:id/confirm` — the code the customer read out. A wrong
   * one costs a try; the fifth cancels the operation. The right one moves the
   * money: through the customer's limits first for a cash-out, then the ledger.
   */
  async confirm(userId: string, txId: string, codeRaw: unknown): Promise<CashOpView> {
    const started = performance.now();
    // The agent and the operation are read together; the ownership check is
    // the same as `cashRowOf`'s, once both are in hand.
    const [me, found] = await Promise.all([this.agents.activeAgentOf(userId), this.agents.txById(txId).catch(() => null)]);
    if (!found || found.agentId !== me.id || (found.kind !== 'cash_in' && found.kind !== 'cash_out')) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'Cash operation not found');
    }
    const row = found;
    if (row.status === 'posted') return agentTxView(row, me.id);
    if (row.status !== 'awaiting_otp') throw this.notWaiting(row);
    if (typeof codeRaw !== 'string' || !/^\d{6}$/.test(codeRaw.trim())) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'The code is six digits.', [{ field: 'code', issue: 'malformed' }]);
    }
    if (!row.otpExpiresAt || row.otpExpiresAt.getTime() <= Date.now()) {
      await this.endWaiting(row.id, 'expired', 'code_expired', 'The customer’s code expired before it was entered.');
      throw new DomainError(ErrorCode.CONFLICT, 'The code has expired. Start the operation again.', [{ issue: 'code_expired' }]);
    }
    if (!row.otpHash || !hashesMatch(hashCode(codeRaw.trim(), row.id), row.otpHash)) {
      await this.wrongCode(row);
    }

    const kind = row.kind as CashKind;
    if (kind === 'cash_out') {
      try {
        await this.payments.authorizeCashOut(this.record(me, row));
      } catch (e) {
        if (e instanceof DomainError) {
          // The customer's limits said no: that is the answer, and it is final.
          await this.endWaiting(row.id, 'failed', e.code, e.message);
          this.metrics?.agentOperations.inc({ kind, outcome: 'refused' });
          throw e;
        }
        // Payments did not answer. Nothing has moved; the code still works
        // until it expires, so the agent can simply try again.
        throw e;
      }
    }

    // The code is used: from here the operation is the job's to finish if
    // this request dies, and a second confirm finds it already moving.
    const [claimed] = await this.db
      .update(agentTransactions)
      .set({ status: 'pending' })
      .where(and(eq(agentTransactions.id, row.id), eq(agentTransactions.status, 'awaiting_otp')))
      .returning();
    if (!claimed) return agentTxView(await this.agents.txById(row.id), me.id);

    const entry =
      kind === 'cash_in'
        ? engagementTemplates.cashIn({
            agentTxId: row.id,
            agentId: me.id,
            customerId: row.customerUserId!,
            amountMinor: BigInt(row.amountMinor),
            commissionMinor: BigInt(row.commissionMinor),
          })
        : engagementTemplates.cashOut({
            agentTxId: row.id,
            agentId: me.id,
            customerId: row.customerUserId!,
            amountMinor: BigInt(row.amountMinor),
            feeMinor: BigInt(row.feeMinor),
            agentShareMinor: BigInt(row.commissionMinor),
            ...(row.superAgentId ? { superAgent: { agentId: row.superAgentId, shareMinor: BigInt(row.superCommissionMinor) } } : {}),
          });
    let posted: AgentTxRow;
    try {
      posted = await this.agents.postTx(claimed, () => entry, (exec, p) => enqueueCashCompleted(exec, me, p));
    } catch (e) {
      // Refused by the ledger (float or wallet too low) — `postTx` marked it
      // failed; a cash-out's hold is released below, now or by the job.
      if (e instanceof DomainError && kind === 'cash_out') await this.tellPayments(await this.agents.txById(row.id), me);
      throw e;
    }
    // The customer's activity feed (and, for a cash-out, the release of its
    // hold) is told after the answer, not before it: the money has moved, the
    // receipt is what the counter is waiting for, and `syncFeed` already
    // finishes any notice that does not land — so waiting for payments here
    // only added its round trip to the M07 budget (cash-in < 300 ms).
    const notice = this.tellPayments(posted, me).catch((e: unknown) => {
      this.logger.warn(`feed notice for ${posted.id} failed; syncFeed will retry: ${(e as Error).message}`);
      return false;
    });
    this.inFlightFeed.add(notice);
    void notice.finally(() => this.inFlightFeed.delete(notice));
    this.metrics?.cashConfirmLatency.observe({ kind }, (performance.now() - started) / 1000);
    return agentTxView(posted, me.id);
  }

  /** Feed notices sent after a confirmation and not yet answered. */
  private readonly inFlightFeed = new Set<Promise<boolean>>();

  /** Waits for every feed notice already sent — for tests, and for an orderly shutdown. */
  async flushFeed(): Promise<void> {
    await Promise.allSettled([...this.inFlightFeed]);
  }

  /** `POST /agents/cash/:id/resend` — a fresh code (the old one stops working), at most three in all. */
  async resend(userId: string, txId: string): Promise<CashOpView> {
    const me = await this.agents.activeAgentOf(userId);
    const row = await this.cashRowOf(me, txId);
    if (row.status !== 'awaiting_otp') throw this.notWaiting(row);
    if (row.otpSends >= CODE_RULES.maxSends) {
      throw new DomainError(ErrorCode.RATE_LIMITED, `A customer can be sent at most ${CODE_RULES.maxSends} codes for one operation. Start again.`, [
        { issue: 'too_many_codes' },
      ]);
    }
    const code = randomDigits(6);
    const [fresh] = await this.db
      .update(agentTransactions)
      .set({
        otpHash: hashCode(code, row.id),
        otpExpiresAt: new Date(Date.now() + this.env.AGENT_OTP_TTL_SECONDS * 1000),
        otpAttempts: 0,
        otpSends: sql`${agentTransactions.otpSends} + 1`,
      })
      .where(and(eq(agentTransactions.id, row.id), eq(agentTransactions.status, 'awaiting_otp')))
      .returning();
    if (!fresh) throw this.notWaiting(await this.agents.txById(row.id));
    const codeSent = await this.sendCode(me, fresh, code);
    return { ...agentTxView(fresh, me.id), codeSent };
  }

  /** `POST /agents/cash/:id/cancel` — the customer changed their mind, or walked away. */
  async cancel(userId: string, txId: string): Promise<CashOpView> {
    const me = await this.agents.activeAgentOf(userId);
    const row = await this.cashRowOf(me, txId);
    if (row.status !== 'awaiting_otp') throw this.notWaiting(row);
    await this.endWaiting(row.id, 'canceled', 'canceled_by_agent', 'Canceled at the counter.');
    const done = await this.agents.txById(row.id);
    await this.tellPayments(done, me);
    return agentTxView(done, me.id);
  }

  /** `GET /agents/cash/:id` — one operation, for the screen waiting on the customer. */
  async one(userId: string, txId: string): Promise<CashOpView> {
    const me = await this.agents.activeAgentOf(userId);
    return agentTxView(await this.cashRowOf(me, txId), me.id);
  }

  // --- Settlement (S35) --------------------------------------------------------

  /**
   * `POST /agents/settlement` — the whole commission balance, and as much
   * float as the agent chooses to return, to the owner's own wallet. Step-up:
   * it is money leaving the agent account.
   */
  async settle(userId: string, stepUp: boolean, input: { float?: unknown }): Promise<AgentTxView> {
    const me = await this.agents.activeAgentOf(userId);
    if (!stepUp) throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you before settling to your wallet.');
    const floatPart = input.float === undefined || input.float === null || input.float === '' ? 0n : toPaisa(input.float, 'float');
    const { floatMinor, commissionMinor } = await this.agents.balances(me.id);
    if (floatPart > floatMinor) {
      throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, `Your float is Rs ${toRupees(floatMinor)}; you cannot return more than that.`, [
        { field: 'float', issue: 'insufficient_float' },
      ]);
    }
    const commission = commissionMinor > 0n ? commissionMinor : 0n;
    const total = commission + floatPart;
    if (total <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'There is nothing to settle: no commission, and no float to return.', [{ issue: 'nothing_to_settle' }]);
    }
    const tx = await this.agents.insertTx({ agentId: me.id, kind: 'settlement', amountMinor: total, commissionMinor: commission, createdBy: userId });
    const done = await this.agents.postTx(
      tx,
      () => engagementTemplates.settle({ settlementId: tx.id, agentId: me.id, ownerId: me.ownerUserId, commissionMinor: commission, floatMinor: floatPart }),
      (exec, posted) => enqueueSettled(exec, me, posted),
    );
    return agentTxView(done, me.id);
  }

  // --- The job's half ----------------------------------------------------------

  /** Codes not entered in time end the operation. */
  async expireCodes(now = new Date()): Promise<number> {
    const rows = await this.db
      .update(agentTransactions)
      .set({ status: 'expired', failureCode: 'code_expired', failureMessage: 'The customer’s code was not entered in time.', completedAt: now })
      .where(and(eq(agentTransactions.status, 'awaiting_otp'), lt(agentTransactions.otpExpiresAt, now)))
      .returning({ kind: agentTransactions.kind });
    for (const r of rows) this.metrics?.agentOperations.inc({ kind: r.kind, outcome: 'expired' });
    return rows.length;
  }

  /**
   * Tells payments what it has not yet heard: posted operations (the feed
   * line) and cash-outs that ended any other way (the hold released).
   */
  async syncFeed(now = new Date()): Promise<number> {
    const due = await this.db
      .select()
      .from(agentTransactions)
      .where(
        and(
          isNull(agentTransactions.feedRecordedAt),
          lt(agentTransactions.createdAt, new Date(now.getTime() - 5_000)),
          or(
            and(inArray(agentTransactions.kind, ['cash_in', 'cash_out']), eq(agentTransactions.status, 'posted')),
            and(eq(agentTransactions.kind, 'cash_out'), inArray(agentTransactions.status, ['failed', 'expired', 'canceled'])),
          ),
        ),
      )
      .orderBy(agentTransactions.createdAt)
      .limit(50);
    let told = 0;
    const agents = new Map<string, AgentRow>();
    for (const row of due) {
      const agent = agents.get(row.agentId) ?? (await this.agents.rowById(row.agentId));
      agents.set(agent.id, agent);
      if (await this.tellPayments(row, agent)) told++;
    }
    return told;
  }

  // --- Helpers -----------------------------------------------------------------

  /** True once payments has heard the operation's final state. */
  private async tellPayments(row: AgentTxRow, agent: AgentRow): Promise<boolean> {
    if (row.kind !== 'cash_in' && row.kind !== 'cash_out') return false;
    if (row.feedRecordedAt) return true;
    try {
      if (row.status === 'posted' && row.kind === 'cash_in') {
        await this.payments.recordCashIn({ ...this.record(agent, row), entryId: row.entryId! });
      } else if (row.status === 'posted') {
        await this.payments.completeCashOut(row.id, row.entryId!);
      } else if (row.kind === 'cash_out' && ['failed', 'expired', 'canceled'].includes(row.status)) {
        await this.payments.failCashOut(row.id, row.failureCode ?? row.status);
      } else {
        return false;
      }
    } catch (e) {
      this.logger.warn(`payments not yet told about ${row.kind} ${row.id}: ${(e as Error).message}`);
      return false;
    }
    await this.db.update(agentTransactions).set({ feedRecordedAt: new Date() }).where(eq(agentTransactions.id, row.id));
    return true;
  }

  private record(agent: AgentRow, row: AgentTxRow) {
    return {
      id: row.id,
      userId: row.customerUserId!,
      agentId: agent.id,
      agentName: agent.businessName ?? agent.agentCode,
      agentCode: agent.agentCode,
      amountMinor: BigInt(row.amountMinor),
      feeMinor: BigInt(row.feeMinor),
    };
  }

  private async sendCode(agent: AgentRow, row: AgentTxRow, code: string): Promise<boolean> {
    const amount = BigInt(row.amountMinor);
    const fee = BigInt(row.feeMinor);
    try {
      await this.gateway.deliverCode({
        customerUserId: row.customerUserId!,
        kind: row.kind as CashKind,
        code,
        amount: toRupees(amount),
        fee: toRupees(fee),
        total: toRupees(amount + fee),
        agentName: agent.businessName ?? agent.agentCode,
        agentCode: agent.agentCode,
        minutes: String(Math.round(this.env.AGENT_OTP_TTL_SECONDS / 60)),
      });
      return true;
    } catch (e) {
      this.logger.warn(`code for ${row.kind} ${row.id} not sent by ${this.gateway.channel}: ${(e as Error).message}`);
      return false;
    }
  }

  private async cashRowOf(agent: AgentRow, txId: string): Promise<AgentTxRow> {
    const row = await this.agents.txById(txId).catch(() => null);
    if (!row || row.agentId !== agent.id || (row.kind !== 'cash_in' && row.kind !== 'cash_out')) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'Cash operation not found');
    }
    return row;
  }

  private async wrongCode(row: AgentTxRow): Promise<never> {
    const [after] = await this.db
      .update(agentTransactions)
      .set({ otpAttempts: sql`${agentTransactions.otpAttempts} + 1` })
      .where(and(eq(agentTransactions.id, row.id), eq(agentTransactions.status, 'awaiting_otp')))
      .returning({ attempts: agentTransactions.otpAttempts });
    const left = CODE_RULES.maxAttempts - (after?.attempts ?? CODE_RULES.maxAttempts);
    if (left <= 0) {
      await this.endWaiting(row.id, 'canceled', 'too_many_attempts', 'Too many wrong codes.');
      this.metrics?.agentOperations.inc({ kind: row.kind, outcome: 'locked' });
      throw new DomainError(ErrorCode.CONFLICT, 'Too many wrong codes: this operation is canceled. Start again if the customer is sure.', [
        { field: 'code', issue: 'too_many_attempts' },
      ]);
    }
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, [
      { field: 'code', issue: 'wrong_code' },
    ]);
  }

  private async endWaiting(id: string, status: 'expired' | 'canceled' | 'failed', code: string, message: string): Promise<void> {
    await this.db
      .update(agentTransactions)
      .set({ status, failureCode: code, failureMessage: message.slice(0, 300), completedAt: new Date() })
      .where(and(eq(agentTransactions.id, id), eq(agentTransactions.status, 'awaiting_otp')));
  }

  private notWaiting(row: AgentTxRow): DomainError {
    return new DomainError(ErrorCode.CONFLICT, `This ${KIND_WORD[row.kind as CashKind] ?? 'operation'} is ${row.status} and no longer waiting for a code.`, [
      { issue: `cash_${row.status}` },
    ]);
  }
}
