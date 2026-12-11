import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, limitedList } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { AGENT_ASSET, coa, engagementTemplates } from '@finfusion/ledger-kit';
import { DB, type EngagementDb } from '../db/db.module.js';
import { loanInstallments, loanRepayments, loans, type LoanInstallmentRow, type LoanRepaymentRow, type LoanRow } from '../db/schema.js';
import { loadEngagementEnv } from '../config/env.js';
import { MoneyClient } from '../clients/money.client.js';
import { SandboxClock } from '../common/sandbox-clock.js';
import { enqueueEvent } from '../events/outbox.js';
import { bpsOf, toPaisa, toRupees } from '../common/money.js';
import { isUuid, isUniqueViolation, text } from '../common/query.js';
import { audit } from '../audit/audit.js';
import { EngagementMetrics } from '../metrics/engagement.metrics.js';
import { RulesCreditScorer, type ScoreResult } from './credit-score.js';
import { pktDateTime } from '../statements/statements.math.js';

const RECONCILE_AFTER_MS = 30_000;
const OPEN: LoanRow['status'][] = ['active', 'overdue', 'defaulted'];

/** The two installments of a loan (ADR-019 §2): half the principal and half the charge each, the odd paisa on the last. */
export function splitInstallments(principal: bigint, charge: bigint, count = 2): Array<{ principal: bigint; charge: bigint }> {
  const out: Array<{ principal: bigint; charge: bigint }> = [];
  const p = principal / BigInt(count);
  const c = charge / BigInt(count);
  for (let i = 0; i < count; i++) {
    const last = i === count - 1;
    out.push({ principal: last ? principal - p * BigInt(count - 1) : p, charge: last ? charge - c * BigInt(count - 1) : c });
  }
  return out;
}

export interface LoanView {
  id: string;
  status: LoanRow['status'];
  asset: 'PKR';
  principal: string;
  charge: string;
  total: string;
  outstanding: string;
  principalDue: string;
  chargeDue: string;
  lateFeeDue: string;
  writtenOff: string;
  score: number | null;
  band: string | null;
  disbursedAt: string | null;
  dueAt: string;
  defaultAt: string;
  closedAt: string | null;
  defaultedAt: string | null;
  /** A loan "day" in seconds — 60 in the sandbox (ADR-019 §6). Screens show it beside the dates. */
  dayLengthSeconds: number;
  installments: Array<{ seq: number; dueAt: string; principal: string; charge: string; lateFee: string; amount: string; status: LoanInstallmentRow['status']; paidLate: boolean; paidAt: string | null }>;
  nextInstallment: { seq: number; dueAt: string; amount: string; overdue: boolean } | null;
  repayments: Array<{ id: string; amount: string; status: LoanRepaymentRow['status']; afterWriteOff: boolean; createdAt: string }>;
  createdAt: string;
}

/**
 * The nano-loan (M07, P7.5; web #61–62, mobile #47–48, admin #53).
 *
 * ## The lifecycle
 *
 * ```
 *  apply ─► pending ─(S39)─► active ─(an installment passes its date)─► overdue
 *                              │                                          │
 *                              └────────(both paid: S40)─► repaid ◄───────┘
 *                                                                         │
 *          30 days after the due date, principal still owed: S41 ─► defaulted ─(paid after all: S42)─► recovered
 * ```
 *
 * Eligibility is the credit score v0 (ADR-018), computed fresh for the
 * decision and stored with it. The database holds the rule that a person has
 * at most one open loan (and none while one is in default). Time is the
 * sandbox clock: a "day" is 60 seconds, so a 30-day loan is due in half an
 * hour and defaults half an hour later.
 *
 * Every movement is the agent-operation shape again: a row written pending,
 * posted with a key derived from it, marked posted — and an outage leaves it
 * pending for the job to post with the same key.
 */
@Injectable()
export class LoansService {
  private readonly logger = new Logger(LoansService.name);
  private readonly env = loadEngagementEnv();

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly money: MoneyClient,
    private readonly scorer: RulesCreditScorer,
    private readonly clock: SandboxClock,
    @Optional() private readonly metrics?: EngagementMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private async openLoanOf(userId: string): Promise<LoanRow | null> {
    const [row] = await this.db
      .select()
      .from(loans)
      .where(and(eq(loans.userId, userId), inArray(loans.status, ['pending', ...OPEN])))
      .limit(1);
    return row ?? null;
  }

  private terms() {
    const min = BigInt(this.env.LOAN_MIN_MINOR);
    return {
      asset: 'PKR' as const,
      min: toRupees(min),
      chargePercent: this.env.LOAN_CHARGE_BPS / 100,
      termDays: this.env.LOAN_TERM_DAYS,
      installments: 2,
      lateFee: toRupees(BigInt(this.env.LOAN_LATE_FEE_MINOR)),
      defaultAfterDays: this.env.LOAN_DEFAULT_AFTER_DAYS,
      dayLengthSeconds: this.clock.dayLengthSeconds,
      accelerated: this.clock.accelerated,
    };
  }

  /** `GET /loans/eligibility` — the score with its reasons, and the offer. */
  async eligibility(userId: string, now = new Date()) {
    const score = await this.scorer.score(userId, now);
    const open = await this.openLoanOf(userId);
    const max = this.maxFor(score);
    const reasons = [
      ...(this.env.ENGAGEMENT_LOANS_ENABLED ? [] : ['lending_paused']),
      ...score.blockers,
      ...(open ? ['open_loan'] : []),
      ...(score.band === 'ineligible' && score.blockers.length === 0 ? ['score_too_low'] : []),
    ];
    return {
      eligible: reasons.length === 0 && max >= BigInt(this.env.LOAN_MIN_MINOR),
      reasons,
      score: score.score,
      band: score.band,
      limit: toRupees(score.limitMinor),
      factors: score.factors,
      version: score.version,
      offer: { ...this.terms(), max: toRupees(max), example: max > 0n ? this.preview(max, now) : null },
      openLoan: open ? await this.view(open) : null,
    };
  }

  private maxFor(score: ScoreResult): bigint {
    const cap = BigInt(this.env.LOAN_MAX_MINOR);
    return score.limitMinor < cap ? score.limitMinor : cap;
  }

  /** What a loan of `principal` taken now would cost and when it is due — the offer card. */
  preview(principal: bigint, now = new Date()) {
    const charge = bpsOf(principal, this.env.LOAN_CHARGE_BPS);
    const term = this.env.LOAN_TERM_DAYS;
    const parts = splitInstallments(principal, charge);
    return {
      principal: toRupees(principal),
      charge: toRupees(charge),
      total: toRupees(principal + charge),
      dueAt: this.clock.addDays(now, term).toISOString(),
      installments: parts.map((p, i) => ({
        seq: i + 1,
        dueAt: this.clock.addDays(now, Math.round((term * (i + 1)) / parts.length)).toISOString(),
        amount: toRupees(p.principal + p.charge),
      })),
    };
  }

  /**
   * `POST /loans` — take a loan. 403 when ineligible (P07), with the factors;
   * the amount within Rs 1,000 and the band's limit; the terms accepted; no
   * open loan; and room in the lending pool.
   */
  async apply(userId: string, input: { amount?: unknown; acceptTerms?: unknown }, now = new Date()): Promise<LoanView> {
    // The feature flag: no new loans, and not stored as the request's answer
    // (a 503 releases the idempotency key), so the same request works once
    // lending is back on.
    if (!this.env.ENGAGEMENT_LOANS_ENABLED) {
      throw new DomainError(ErrorCode.SERVICE_UNAVAILABLE, 'New nano-loans are paused for now. Open loans can still be repaid.', [{ issue: 'lending_paused' }]);
    }
    if (input.acceptTerms !== true) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Accept the loan terms to borrow.', [{ field: 'acceptTerms', issue: 'required' }]);
    }
    const amount = toPaisa(input.amount);
    const min = BigInt(this.env.LOAN_MIN_MINOR);
    if (amount < min) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `You can borrow from Rs ${toRupees(min)}.`, [{ field: 'amount', issue: 'below_minimum' }]);
    }
    if (await this.openLoanOf(userId)) {
      throw new DomainError(ErrorCode.CONFLICT, 'Repay your current loan before taking another.', [{ issue: 'open_loan' }]);
    }
    const score = await this.scorer.score(userId, now);
    if (score.band === 'ineligible') {
      throw new DomainError(
        ErrorCode.FORBIDDEN,
        score.blockers.includes('loan_in_default')
          ? 'A loan in default must be repaid first.'
          : score.blockers.includes('kyc_required')
            ? 'Verify your identity (KYC) to borrow.'
            : `Your score of ${score.score} is below 500, the lowest that can borrow.`,
        [{ issue: 'ineligible' }, ...score.factors.map((f) => ({ field: f.key, issue: `${f.points >= 0 ? '+' : ''}${f.points}` }))],
      );
    }
    const max = this.maxFor(score);
    if (amount > max) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Your limit is Rs ${toRupees(max)} (band ${score.band}).`, [{ field: 'amount', issue: 'over_limit' }]);
    }
    const [{ out }] = (await this.db.execute(sql`
      SELECT coalesce(sum(principal_due_minor) FILTER (WHERE status IN ('pending','active','overdue')), 0)::text AS out FROM engagement.loans
    `)) as unknown as Array<{ out: string }>;
    if (BigInt(out) + amount > BigInt(this.env.LOANS_POOL_LIMIT_MINOR)) {
      throw new DomainError(ErrorCode.CONFLICT, 'Nano-loans are paused while the lending pool is fully lent. Try again later.', [{ issue: 'lending_paused' }]);
    }

    const charge = bpsOf(amount, this.env.LOAN_CHARGE_BPS);
    const term = this.env.LOAN_TERM_DAYS;
    const dueAt = this.clock.addDays(now, term);
    const parts = splitInstallments(amount, charge);
    let loan: LoanRow;
    try {
      loan = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(loans)
          .values({
            userId,
            principalMinor: amount.toString(),
            chargeMinor: charge.toString(),
            principalDueMinor: amount.toString(),
            chargeDueMinor: charge.toString(),
            scoreId: score.scoreId,
            score: score.score,
            band: score.band,
            dayLengthSeconds: this.clock.dayLengthSeconds,
            dueAt,
            defaultAt: this.clock.addDays(dueAt, this.env.LOAN_DEFAULT_AFTER_DAYS),
          })
          .returning();
        await tx.insert(loanInstallments).values(
          parts.map((p, i) => ({
            loanId: row.id,
            seq: i + 1,
            dueAt: this.clock.addDays(now, Math.round((term * (i + 1)) / parts.length)),
            principalMinor: p.principal.toString(),
            chargeMinor: p.charge.toString(),
          })),
        );
        await audit(tx, { kind: 'loan', id: row.id }, { kind: 'user', id: userId }, 'loan.applied', { amount: toRupees(amount), score: score.score, band: score.band });
        return row;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, 'Repay your current loan before taking another.', [{ issue: 'open_loan' }]);
      throw e;
    }
    const done = await this.disburse(loan).catch((e: unknown) => {
      if (e instanceof DomainError) throw e;
      this.logger.warn(`loan ${loan.id} pending: ${(e as Error).message}`);
      return loan;
    });
    return this.view(done);
  }

  /** S39, and the loan goes live. */
  private async disburse(loan: LoanRow): Promise<LoanRow> {
    let entryId: string;
    try {
      entryId = (await this.money.postEntry(engagementTemplates.loanDisbursed({ loanId: loan.id, userId: loan.userId, principalMinor: BigInt(loan.principalMinor) }))).entryId;
    } catch (e) {
      if (e instanceof DomainError) {
        await this.db.update(loans).set({ status: 'failed', failureCode: e.code, closedAt: new Date() }).where(and(eq(loans.id, loan.id), eq(loans.status, 'pending')));
      }
      throw e;
    }
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(loans)
        .set({ status: 'active', entryId, disbursedAt: new Date() })
        .where(and(eq(loans.id, loan.id), eq(loans.status, 'pending')))
        .returning();
      if (!row) {
        const [again] = await tx.select().from(loans).where(eq(loans.id, loan.id)).limit(1);
        return again;
      }
      const inst = await tx.select().from(loanInstallments).where(eq(loanInstallments.loanId, row.id)).orderBy(asc(loanInstallments.seq));
      await enqueueEvent(tx, Topics.loan.disbursed, row.id, {
        loanId: row.id,
        userId: row.userId,
        asset: AGENT_ASSET,
        principal: toRupees(row.principalMinor),
        charge: toRupees(row.chargeMinor),
        total: toRupees(BigInt(row.principalMinor) + BigInt(row.chargeMinor)),
        dueAt: row.dueAt.toISOString(),
        firstInstallment: toRupees(BigInt(inst[0].principalMinor) + BigInt(inst[0].chargeMinor)),
        firstDueAt: inst[0].dueAt.toISOString(),
        // For the notification: Pakistan time, as a person reads it.
        firstDueText: pktDateTime(inst[0].dueAt.toISOString()),
        entryId,
      });
      this.metrics?.loans.inc({ event: 'disbursed' });
      return row;
    });
  }

  /**
   * `POST /loans/:id/repay` — the next installment (`installment`), or all
   * that is left (`full`, paying early). S40, or S42 for a loan already
   * written off. One repayment at a time per loan, held by the database.
   */
  async repay(userId: string, loanId: string, modeRaw: unknown, now = new Date()): Promise<LoanView> {
    const loan = await this.ownLoan(userId, loanId);
    if (!OPEN.includes(loan.status)) {
      throw new DomainError(ErrorCode.CONFLICT, `This loan is ${loan.status}; there is nothing to repay.`, [{ issue: `loan_${loan.status}` }]);
    }
    const mode = modeRaw ?? 'installment';
    if (mode !== 'installment' && mode !== 'full') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'mode must be installment or full', [{ field: 'mode', issue: 'malformed' }]);
    }
    const unpaid = (await this.db.select().from(loanInstallments).where(eq(loanInstallments.loanId, loan.id)).orderBy(asc(loanInstallments.seq))).filter(
      (i) => i.status !== 'paid',
    );
    if (unpaid.length === 0) throw new DomainError(ErrorCode.CONFLICT, 'Nothing is left to repay.', [{ issue: 'nothing_due' }]);
    const paying = mode === 'full' ? unpaid : [unpaid[0]];
    const sum = (f: (i: LoanInstallmentRow) => string) => paying.reduce((t, i) => t + BigInt(f(i)), 0n);
    let repayment: LoanRepaymentRow;
    try {
      [repayment] = (await this.db
        .insert(loanRepayments)
        .values({
          loanId: loan.id,
          userId,
          installmentSeqs: paying.map((i) => i.seq),
          principalMinor: sum((i) => i.principalMinor).toString(),
          chargeMinor: sum((i) => i.chargeMinor).toString(),
          lateFeeMinor: sum((i) => i.lateFeeMinor).toString(),
          afterWriteOff: loan.status === 'defaulted',
        })
        .returning()) as [LoanRepaymentRow];
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, 'A repayment for this loan is already going through.', [{ issue: 'repayment_in_progress' }]);
      throw e;
    }
    await this.postRepayment(repayment, now);
    return this.view(await this.ownLoan(userId, loanId));
  }

  private async postRepayment(r: LoanRepaymentRow, now = new Date()): Promise<void> {
    let entryId: string;
    try {
      entryId = (
        await this.money.postEntry(
          engagementTemplates.loanRepaid({
            repaymentId: r.id,
            loanId: r.loanId,
            userId: r.userId,
            principalMinor: BigInt(r.principalMinor),
            chargeMinor: BigInt(r.chargeMinor),
            lateFeeMinor: BigInt(r.lateFeeMinor),
            writtenOff: r.afterWriteOff,
          }),
        )
      ).entryId;
    } catch (e) {
      if (e instanceof DomainError) {
        await this.db.update(loanRepayments).set({ status: 'failed', failureCode: e.code, completedAt: new Date() }).where(and(eq(loanRepayments.id, r.id), eq(loanRepayments.status, 'pending')));
        if (e.code === ErrorCode.INSUFFICIENT_FUNDS) {
          throw new DomainError(e.code, `Your wallet needs Rs ${toRupees(BigInt(r.principalMinor) + BigInt(r.chargeMinor) + BigInt(r.lateFeeMinor))} for this repayment.`, [{ issue: 'insufficient_funds' }]);
        }
      }
      throw e;
    }
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(loanRepayments)
        .set({ status: 'posted', entryId, completedAt: new Date() })
        .where(and(eq(loanRepayments.id, r.id), eq(loanRepayments.status, 'pending')))
        .returning();
      if (!done) return;
      for (const seq of r.installmentSeqs) {
        await tx.execute(sql`
          UPDATE engagement.loan_installments
          SET paid_late = (status IN ('overdue','written_off') OR due_at < ${now.toISOString()}::timestamptz), status = 'paid', paid_at = ${now.toISOString()}::timestamptz
          WHERE loan_id = ${r.loanId}::uuid AND seq = ${seq} AND status <> 'paid'
        `);
      }
      const [left] = (await tx.execute(sql`
        SELECT count(*) FILTER (WHERE status <> 'paid')::int AS unpaid, count(*) FILTER (WHERE status = 'overdue')::int AS overdue
        FROM engagement.loan_installments WHERE loan_id = ${r.loanId}::uuid
      `)) as unknown as Array<{ unpaid: number; overdue: number }>;
      const [loan] = await tx.select().from(loans).where(eq(loans.id, r.loanId)).limit(1);
      const closing = (left?.unpaid ?? 0) === 0;
      const status: LoanRow['status'] = closing ? (loan.status === 'defaulted' ? 'recovered' : 'repaid') : loan.status === 'defaulted' ? 'defaulted' : (left?.overdue ?? 0) > 0 ? 'overdue' : 'active';
      const [after] = await tx
        .update(loans)
        .set({
          principalDueMinor: sql`${loans.principalDueMinor} - ${r.principalMinor}::numeric`,
          chargeDueMinor: sql`${loans.chargeDueMinor} - ${r.chargeMinor}::numeric`,
          lateFeeDueMinor: sql`${loans.lateFeeDueMinor} - ${r.lateFeeMinor}::numeric`,
          status,
          closedAt: closing ? now : null,
        })
        .where(eq(loans.id, r.loanId))
        .returning();
      const paid = BigInt(r.principalMinor) + BigInt(r.chargeMinor) + BigInt(r.lateFeeMinor);
      await enqueueEvent(tx, Topics.loan.repaid, r.loanId, {
        loanId: r.loanId,
        repaymentId: r.id,
        userId: r.userId,
        asset: AGENT_ASSET,
        amount: toRupees(paid),
        remaining: toRupees(BigInt(after.principalDueMinor) + BigInt(after.chargeDueMinor) + BigInt(after.lateFeeDueMinor)),
        fullyRepaid: closing,
        afterDefault: r.afterWriteOff,
        entryId,
      });
      await audit(tx, { kind: 'loan', id: r.loanId }, { kind: 'user', id: r.userId }, 'loan.repaid', { amount: toRupees(paid), status });
      this.metrics?.loans.inc({ event: closing ? (status === 'recovered' ? 'recovered' : 'repaid') : 'installment' });
    });
  }

  // --- The job's half ---------------------------------------------------------

  /** Installments past their date: overdue, with the late fee, once. */
  async markOverdue(now = new Date()): Promise<number> {
    const fee = BigInt(this.env.LOAN_LATE_FEE_MINOR).toString();
    const rows = (await this.db.execute(sql`
      UPDATE engagement.loan_installments i
      SET status = 'overdue', late_fee_minor = ${fee}::numeric
      FROM engagement.loans l
      WHERE i.loan_id = l.id AND i.status = 'due' AND i.due_at < ${now.toISOString()}::timestamptz AND l.status IN ('active','overdue')
      RETURNING i.loan_id
    `)) as unknown as Array<{ loan_id: string }>;
    for (const loanId of new Set(rows.map((r) => r.loan_id))) {
      const n = rows.filter((r) => r.loan_id === loanId).length;
      await this.db
        .update(loans)
        .set({ status: 'overdue', lateFeeDueMinor: sql`${loans.lateFeeDueMinor} + ${(BigInt(fee) * BigInt(n)).toString()}::numeric` })
        .where(and(eq(loans.id, loanId), inArray(loans.status, ['active', 'overdue'])));
      this.metrics?.loans.inc({ event: 'overdue' });
    }
    return rows.length;
  }

  /** Thirty days past the due date with principal owed: S41, the remaining principal written off. */
  async defaultDue(now = new Date()): Promise<number> {
    const due = await this.db
      .select()
      .from(loans)
      .where(and(inArray(loans.status, ['active', 'overdue']), lt(loans.defaultAt, now)))
      .limit(50);
    let n = 0;
    for (const l of due) if (await this.writeOff(l, { kind: 'system' }, null)) n++;
    return n;
  }

  /** S41 for one loan — the job at default, or a reviewer early (admin #53). */
  async writeOff(l: LoanRow, actor: { kind: 'system' } | { kind: 'reviewer'; id: string }, note: string | null): Promise<boolean> {
    const principal = BigInt(l.principalDueMinor);
    let entryId: string | null = null;
    if (principal > 0n) {
      entryId = (await this.money.postEntry(engagementTemplates.loanWrittenOff({ loanId: l.id, userId: l.userId, principalMinor: principal }))).entryId;
    }
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(loans)
        .set({ status: 'defaulted', defaultedAt: new Date(), writtenOffMinor: principal.toString(), writeoffEntryId: entryId })
        .where(and(eq(loans.id, l.id), inArray(loans.status, ['active', 'overdue'])))
        .returning();
      if (!row) return false;
      await tx
        .update(loanInstallments)
        .set({ status: 'written_off' })
        .where(and(eq(loanInstallments.loanId, l.id), inArray(loanInstallments.status, ['due', 'overdue'])));
      await enqueueEvent(tx, Topics.loan.defaulted, l.id, {
        loanId: l.id,
        userId: l.userId,
        asset: AGENT_ASSET,
        writtenOff: toRupees(principal),
        owed: toRupees(principal + BigInt(l.chargeDueMinor) + BigInt(l.lateFeeDueMinor)),
        entryId,
      });
      await audit(tx, { kind: 'loan', id: l.id }, actor, 'loan.defaulted', { writtenOff: toRupees(principal), note });
      this.metrics?.loans.inc({ event: 'defaulted' });
      return true;
    });
  }

  /** Disbursements and repayments an outage left pending, posted again with their own keys. */
  async reconcile(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RECONCILE_AFTER_MS);
    let n = 0;
    for (const l of await this.db.select().from(loans).where(and(eq(loans.status, 'pending'), lt(loans.createdAt, cutoff))).limit(50)) {
      try {
        if ((await this.disburse(l)).status === 'active') n++;
      } catch (e) {
        if (!(e instanceof DomainError)) this.logger.warn(`loan ${l.id} still pending: ${(e as Error).message}`);
      }
    }
    for (const r of await this.db.select().from(loanRepayments).where(and(eq(loanRepayments.status, 'pending'), lt(loanRepayments.createdAt, cutoff))).limit(50)) {
      try {
        await this.postRepayment(r, now);
        n++;
      } catch (e) {
        if (!(e instanceof DomainError)) this.logger.warn(`repayment ${r.id} still pending: ${(e as Error).message}`);
      }
    }
    return n;
  }

  /** Open loans by state (M07 §9). */
  async refreshGauges(): Promise<void> {
    if (!this.metrics) return;
    const rows = (await this.db.execute(sql`
      SELECT status, count(*)::int AS n FROM engagement.loans WHERE status IN ('active','overdue','defaulted') GROUP BY status
    `)) as unknown as Array<{ status: string; n: number }>;
    for (const state of ['active', 'overdue', 'defaulted']) this.metrics.loansOutstanding.set({ state }, rows.find((r) => r.status === state)?.n ?? 0);
  }

  // --- Reading ------------------------------------------------------------------

  private async ownLoan(userId: string, loanId: string): Promise<LoanRow> {
    if (!isUuid(loanId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Loan not found');
    const [row] = await this.db.select().from(loans).where(and(eq(loans.id, loanId), eq(loans.userId, userId))).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Loan not found');
    return row;
  }

  async list(userId: string) {
    const page = limitedList(await this.db.select().from(loans).where(eq(loans.userId, userId)).orderBy(desc(loans.createdAt)).limit(51), 50);
    return { data: await Promise.all(page.data.map((r) => this.view(r))), meta: page.meta };
  }

  async one(userId: string, loanId: string): Promise<LoanView> {
    return this.view(await this.ownLoan(userId, loanId));
  }

  async view(l: LoanRow): Promise<LoanView> {
    const [inst, reps] = await Promise.all([
      this.db.select().from(loanInstallments).where(eq(loanInstallments.loanId, l.id)).orderBy(asc(loanInstallments.seq)),
      this.db.select().from(loanRepayments).where(eq(loanRepayments.loanId, l.id)).orderBy(asc(loanRepayments.createdAt)),
    ]);
    const next = inst.find((i) => i.status !== 'paid');
    const amountOf = (i: LoanInstallmentRow) => BigInt(i.principalMinor) + BigInt(i.chargeMinor) + BigInt(i.lateFeeMinor);
    return {
      id: l.id,
      status: l.status,
      asset: 'PKR',
      principal: toRupees(l.principalMinor),
      charge: toRupees(l.chargeMinor),
      total: toRupees(BigInt(l.principalMinor) + BigInt(l.chargeMinor)),
      outstanding: toRupees(BigInt(l.principalDueMinor) + BigInt(l.chargeDueMinor) + BigInt(l.lateFeeDueMinor)),
      principalDue: toRupees(l.principalDueMinor),
      chargeDue: toRupees(l.chargeDueMinor),
      lateFeeDue: toRupees(l.lateFeeDueMinor),
      writtenOff: toRupees(l.writtenOffMinor),
      score: l.score,
      band: l.band,
      disbursedAt: l.disbursedAt?.toISOString() ?? null,
      dueAt: l.dueAt.toISOString(),
      defaultAt: l.defaultAt.toISOString(),
      closedAt: l.closedAt?.toISOString() ?? null,
      defaultedAt: l.defaultedAt?.toISOString() ?? null,
      dayLengthSeconds: l.dayLengthSeconds,
      installments: inst.map((i) => ({
        seq: i.seq,
        dueAt: i.dueAt.toISOString(),
        principal: toRupees(i.principalMinor),
        charge: toRupees(i.chargeMinor),
        lateFee: toRupees(i.lateFeeMinor),
        amount: toRupees(amountOf(i)),
        status: i.status,
        paidLate: i.paidLate,
        paidAt: i.paidAt?.toISOString() ?? null,
      })),
      nextInstallment: next && OPEN.includes(l.status) ? { seq: next.seq, dueAt: next.dueAt.toISOString(), amount: toRupees(amountOf(next)), overdue: next.status !== 'due' } : null,
      repayments: reps.map((r) => ({
        id: r.id,
        amount: toRupees(BigInt(r.principalMinor) + BigInt(r.chargeMinor) + BigInt(r.lateFeeMinor)),
        status: r.status,
        afterWriteOff: r.afterWriteOff,
        createdAt: r.createdAt.toISOString(),
      })),
      createdAt: l.createdAt.toISOString(),
    };
  }

  // --- The platform's side (admin #53) ------------------------------------------

  /** The portfolio, and the receivable reconciled: the ledger's balance against every open loan's principal. */
  async portfolio(q: { status?: string }) {
    const [sums] = (await this.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE status = 'active')::int AS active,
        count(*) FILTER (WHERE status = 'overdue')::int AS overdue,
        count(*) FILTER (WHERE status = 'defaulted')::int AS defaulted,
        count(*) FILTER (WHERE status = 'repaid')::int AS repaid,
        count(*) FILTER (WHERE status = 'recovered')::int AS recovered,
        coalesce(sum(principal_minor) FILTER (WHERE status NOT IN ('pending','failed')), 0)::text AS lent,
        coalesce(sum(principal_due_minor) FILTER (WHERE status IN ('active','overdue')), 0)::text AS receivable,
        coalesce(sum(principal_due_minor + charge_due_minor + late_fee_due_minor) FILTER (WHERE status IN ('active','overdue','defaulted')), 0)::text AS owed,
        coalesce(sum(written_off_minor), 0)::text AS written_off,
        coalesce(sum(written_off_minor) FILTER (WHERE status = 'recovered'), 0)::text AS recovered_principal
      FROM engagement.loans
    `)) as unknown as Array<Record<string, string | number>>;
    const s = sums;
    const ledger = await this.money.balance(coa.loansReceivable(AGENT_ASSET).code).catch(() => null);
    // An ASSET reads CR-positive here, so the receivable's debit balance comes back negative.
    const ledgerReceivable = ledger === null ? null : -ledger;
    const expected = BigInt(s.receivable);
    const rows = await this.db
      .select()
      .from(loans)
      .where(q.status ? eq(loans.status, q.status as LoanRow['status']) : undefined)
      .orderBy(desc(loans.createdAt))
      .limit(100);
    return {
      asset: 'PKR' as const,
      counts: { active: s.active, overdue: s.overdue, defaulted: s.defaulted, repaid: s.repaid, recovered: s.recovered },
      lent: toRupees(s.lent),
      owed: toRupees(s.owed),
      writtenOff: toRupees(s.written_off),
      recoveredPrincipal: toRupees(s.recovered_principal),
      pool: { limit: toRupees(BigInt(this.env.LOANS_POOL_LIMIT_MINOR)), used: toRupees(expected) },
      receivable: {
        expected: toRupees(expected),
        ledger: ledgerReceivable === null ? null : toRupees(ledgerReceivable),
        matches: ledgerReceivable === null ? null : ledgerReceivable === expected,
      },
      dayLengthSeconds: this.clock.dayLengthSeconds,
      data: await Promise.all(rows.map(async (r) => ({ ...(await this.view(r)), userId: r.userId, writeOffRequest: writeOffRequestOf(r) }))),
    };
  }

  async adminOne(loanId: string) {
    if (!isUuid(loanId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Loan not found');
    const [row] = await this.db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Loan not found');
    return { ...(await this.view(row)), userId: row.userId, writeOffRequest: writeOffRequestOf(row) };
  }

  private async loanForReview(reviewerId: string, loanId: string): Promise<LoanRow> {
    if (!isUuid(loanId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Loan not found');
    const [row] = await this.db.select().from(loans).where(eq(loans.id, loanId)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Loan not found');
    if (row.userId === reviewerId) throw new DomainError(ErrorCode.FORBIDDEN, 'You cannot decide your own loan.', [{ issue: 'own_loan' }]);
    return row;
  }

  /**
   * `POST /admin/loans/:id/write-off` — a reviewer *asks* to write off an
   * overdue loan before its default date, with a note (admin #53, "write-offs
   * (approval)"). Nothing posts: S41 waits for a second reviewer's approval,
   * the campaigns' four-eyes rule applied to a loss.
   */
  async adminRequestWriteOff(reviewerId: string, loanId: string, noteRaw: unknown) {
    const note = text(noteRaw, 'note', 300, { min: 3 })!;
    const row = await this.loanForReview(reviewerId, loanId);
    if (row.status !== 'overdue') throw new DomainError(ErrorCode.CONFLICT, 'Only an overdue loan can be written off early.', [{ issue: `loan_${row.status}` }]);
    if (row.writeOffRequestedBy) {
      throw new DomainError(ErrorCode.CONFLICT, 'A write-off is already waiting for approval.', [{ issue: 'write_off_pending' }]);
    }
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(loans)
        .set({ writeOffRequestedBy: reviewerId, writeOffRequestedAt: new Date(), writeOffNote: note })
        .where(and(eq(loans.id, row.id), eq(loans.status, 'overdue'), isNull(loans.writeOffRequestedBy)))
        .returning({ id: loans.id });
      if (!done) throw new DomainError(ErrorCode.CONFLICT, 'The loan changed; look again.', [{ issue: 'loan_changed' }]);
      await audit(tx, { kind: 'loan', id: row.id }, { kind: 'reviewer', id: reviewerId }, 'loan.write_off_requested', { note });
    });
    return this.adminOne(loanId);
  }

  /** `POST /admin/loans/:id/write-off/approve` — a *second* reviewer approves, and S41 posts. */
  async adminApproveWriteOff(reviewerId: string, loanId: string) {
    const row = await this.loanForReview(reviewerId, loanId);
    if (!row.writeOffRequestedBy) throw new DomainError(ErrorCode.CONFLICT, 'Nobody has asked to write this loan off.', [{ issue: 'no_write_off_request' }]);
    if (row.writeOffRequestedBy === reviewerId) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Someone other than the reviewer who asked must approve a write-off.', [{ issue: 'four_eyes' }]);
    }
    if (row.status !== 'overdue') throw new DomainError(ErrorCode.CONFLICT, 'Only an overdue loan can be written off early.', [{ issue: `loan_${row.status}` }]);
    const note = `${row.writeOffNote ?? ''} (asked by ${row.writeOffRequestedBy}, approved by ${reviewerId})`;
    await this.writeOff(row, { kind: 'reviewer', id: reviewerId }, note);
    return this.adminOne(loanId);
  }

  /** `POST /admin/loans/:id/write-off/cancel` — withdraw the request; nothing was posted. */
  async adminCancelWriteOff(reviewerId: string, loanId: string) {
    const row = await this.loanForReview(reviewerId, loanId);
    if (!row.writeOffRequestedBy) throw new DomainError(ErrorCode.CONFLICT, 'Nobody has asked to write this loan off.', [{ issue: 'no_write_off_request' }]);
    await this.db.transaction(async (tx) => {
      await tx.update(loans).set({ writeOffRequestedBy: null, writeOffRequestedAt: null, writeOffNote: null }).where(eq(loans.id, row.id));
      await audit(tx, { kind: 'loan', id: row.id }, { kind: 'reviewer', id: reviewerId }, 'loan.write_off_cancelled', { requestedBy: row.writeOffRequestedBy });
    });
    return this.adminOne(loanId);
  }

  /** ADR-018's table, for the admin's credit-score page: read-only, because a weight is a money rule. */
  scoreConfig() {
    return {
      version: 'v0-rules',
      base: 300,
      clamp: [300, 850],
      factors: [
        { key: 'kyc_tier', rule: 'tier 1 +50, tier 2 +100, business +150; tier 0 cannot borrow' },
        { key: 'account_age', rule: '+2 per day since the first money movement, up to +100' },
        { key: 'activity', rule: '+3 per money movement in the last 90 days, up to +120' },
        { key: 'balance', rule: '+1 per Rs 1,000 of average PKR balance over 30 days, up to +100' },
        { key: 'income', rule: '+5 per week with money coming in, of the last 12, up to +60' },
        { key: 'repaid_on_time', rule: '+30 per loan repaid on time, up to +90' },
        { key: 'late_installments', rule: '-20 per installment paid late' },
        { key: 'past_default', rule: '-100 for a default since repaid; an unrepaid default cannot borrow' },
      ],
      bands: [
        { band: 'A', from: 790, limit: '25000.00' },
        { band: 'B', from: 720, limit: '10000.00' },
        { band: 'C', from: 650, limit: '5000.00' },
        { band: 'D', from: 580, limit: '2500.00' },
        { band: 'E', from: 500, limit: '1000.00' },
      ],
      adr: 'docs/decisions/ADR-018-credit-score-v0.md',
    };
  }

}

/** An early write-off waiting for its second reviewer — shown only while the loan can still be written off early. */
export function writeOffRequestOf(r: LoanRow): { requestedBy: string; requestedAt: string; note: string } | null {
  if (!r.writeOffRequestedBy || !r.writeOffRequestedAt || r.status !== 'overdue') return null;
  return { requestedBy: r.writeOffRequestedBy, requestedAt: r.writeOffRequestedAt.toISOString(), note: r.writeOffNote ?? '' };
}
