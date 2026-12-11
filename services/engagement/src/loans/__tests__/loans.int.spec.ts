import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { KycClient } from '../../clients/kyc.client.js';
import { SandboxClock } from '../../common/sandbox-clock.js';
import { RulesCreditScorer } from '../credit-score.js';
import { LoansService } from '../loans.service.js';
import { loanInstallments, outbox } from '../../db/schema.js';
import {
  balanceOf,
  closeEngagementDb,
  engagementDb,
  engagementMetrics,
  fund,
  newId,
  startFakeKyc,
  startFakeMoney,
  type EngagementHandleDb,
  type FakeKyc,
  type FakeMoney,
} from '../../__tests__/integration/harness.js';

/**
 * The nano-loan's whole lifecycle against real Postgres (P7.5), on the sandbox
 * clock (a day is 60 seconds): the score and its offer, every refusal, S39 out,
 * S40 back by installment and in full, overdue with its late fee, default and
 * write-off (S41), repayment after default (S42), and the score remembering
 * all of it.
 */

let money: FakeMoney;
let kyc: FakeKyc;
let db: EngagementHandleDb;
let loans: LoansService;
let scorer: RulesCreditScorer;
const DAY = 60_000; // the sandbox day, in ms

beforeAll(async () => {
  [money, kyc] = await Promise.all([startFakeMoney(), startFakeKyc()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  db = await engagementDb();
  const clock = new SandboxClock();
  scorer = new RulesCreditScorer(db, new MoneyClient(), new KycClient(), clock);
  loans = new LoansService(db, new MoneyClient(), scorer, clock, engagementMetrics());
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close()]);
  await closeEngagementDb();
});

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}
const issue = (e: DomainError) => e.details?.[0]?.issue;
const walletOf = (userId: string) => balanceOf(money, `LIABILITY:USER:${userId}:PKR:AVAILABLE`);

/**
 * A verified customer with sixty (sandbox) days of history — the score's days
 * are the loan's days, 60 seconds here: Rs 100,000 arriving 60
 * days ago and a small credit every week since — score 300 + 50 (tier 1) +
 * 100 (age) + 27 (9 movements) + 100 (balance) + 45 (9 income weeks) = 622,
 * band D, a Rs 2,500 limit. The wallet balance for repayments is funded
 * separately, as the ledger's I4 check reads it.
 */
function customer(now: Date, tier = 'tier1') {
  const userId = newId();
  kyc.tiers.set(userId, tier);
  const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY);
  const account = `LIABILITY:USER:${userId}:PKR:AVAILABLE`;
  money.log.push({ account, direction: 'CR', amountMinor: 10_000_000n, type: 'demo_funding', entryId: randomUUID(), at: at(60) });
  for (let w = 1; w <= 8; w++) money.log.push({ account, direction: 'CR', amountMinor: 10_000n, type: 'p2p_transfer', entryId: randomUUID(), at: at(w * 7 - 3) });
  fund(money, userId, 'PKR', 10_000_000n);
  return userId;
}

async function eventsAbout(loanId: string, topic: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic)).orderBy(asc(outbox.createdAt));
  return rows.map((r) => (r.payload as { payload: Record<string, unknown> }).payload).filter((p) => p.loanId === loanId);
}

describe('eligibility (ADR-018)', () => {
  it('scores from the wallet and the tier, explains every factor, and offers up to the band’s limit', async () => {
    const now = new Date();
    const u = customer(now);
    const e = await loans.eligibility(u, now);
    expect(e).toMatchObject({ eligible: true, reasons: [], score: 622, band: 'D', limit: '2500.00' });
    expect(e.factors.map((f) => [f.key, f.points])).toEqual([
      ['kyc_tier', 50],
      ['account_age', 100],
      ['activity', 27],
      ['balance', 100],
      ['income', 45],
      ['repaid_on_time', 0],
    ]);
    expect(e.offer).toMatchObject({ min: '1000.00', max: '2500.00', chargePercent: 5, termDays: 30, installments: 2, lateFee: '100.00', dayLengthSeconds: 60 });
    expect(e.offer.example).toMatchObject({ principal: '2500.00', charge: '125.00', total: '2625.00' });
  });

  it('an unverified customer cannot borrow: 403, with the factors', async () => {
    const now = new Date();
    const u = customer(now, 'tier0');
    expect((await loans.eligibility(u, now)).reasons).toContain('kyc_required');
    const e = await refusal(loans.apply(u, { amount: '1000', acceptTerms: true }, now));
    expect(e.code).toBe('forbidden');
    expect(issue(e)).toBe('ineligible');
  });
});

describe('the lending flag (Shared Context: feature flags for risky features)', () => {
  it('paused: no new loan, the reason said, and an open loan still repays', async () => {
    const now = new Date();
    const u = customer(now);
    const open = await loans.apply(u, { amount: '1000', acceptTerms: true }, now);
    process.env.ENGAGEMENT_LOANS_ENABLED = 'false';
    let paused: LoansService;
    try {
      paused = new LoansService(db, new MoneyClient(), scorer, new SandboxClock(), engagementMetrics());
    } finally {
      delete process.env.ENGAGEMENT_LOANS_ENABLED;
    }
    const other = customer(now);
    expect((await paused.eligibility(other, now)).reasons).toContain('lending_paused');
    const e = await refusal(paused.apply(other, { amount: '1000', acceptTerms: true }, now));
    expect(e.code).toBe('service_unavailable');
    expect(issue(e)).toBe('lending_paused');
    // Repaying is never paused.
    expect(await paused.repay(u, open.id, 'full', now)).toMatchObject({ status: 'repaid' });
  });
});

describe('a loan, repaid', () => {
  it('pays out (S39), is repaid by installment and — once late — in full (S40), and closes', async () => {
    const now = new Date();
    const u = customer(now);
    expect(issue(await refusal(loans.apply(u, { amount: '2000', acceptTerms: false }, now)))).toBe('required');
    expect(issue(await refusal(loans.apply(u, { amount: '999', acceptTerms: true }, now)))).toBe('below_minimum');
    expect(issue(await refusal(loans.apply(u, { amount: '2500.01', acceptTerms: true }, now)))).toBe('over_limit');

    const before = walletOf(u);
    const loan = await loans.apply(u, { amount: '2000', acceptTerms: true }, now);
    expect(loan).toMatchObject({ status: 'active', principal: '2000.00', charge: '100.00', total: '2100.00', outstanding: '2100.00', band: 'D', dayLengthSeconds: 60 });
    expect(new Date(loan.dueAt).getTime() - now.getTime()).toBe(30 * DAY);
    expect(loan.installments.map((i) => [i.seq, i.amount, new Date(i.dueAt).getTime() - now.getTime()])).toEqual([
      [1, '1050.00', 15 * DAY],
      [2, '1050.00', 30 * DAY],
    ]);
    expect(walletOf(u) - before).toBe(200_000n);
    expect(balanceOf(money, 'ASSET:SYSTEM:LOANS_RECEIVABLE:PKR')).toBeLessThanOrEqual(-200_000n);
    expect((await eventsAbout(loan.id, Topics.loan.disbursed))[0]).toMatchObject({ principal: '2000.00', total: '2100.00', firstInstallment: '1050.00' });
    expect(issue(await refusal(loans.apply(u, { amount: '1000', acceptTerms: true }, now)))).toBe('open_loan');

    const first = await loans.repay(u, loan.id, 'installment', now);
    expect(first).toMatchObject({ status: 'active', outstanding: '1050.00', nextInstallment: { seq: 2, amount: '1050.00', overdue: false } });
    expect(first.installments[0]).toMatchObject({ status: 'paid', paidLate: false });
    expect(walletOf(u) - before).toBe(200_000n - 105_000n);

    // Day 31: the second installment is overdue, with the Rs 100 fee, once.
    const late = new Date(now.getTime() + 31 * DAY);
    expect(await loans.markOverdue(late)).toBeGreaterThanOrEqual(1);
    await loans.markOverdue(late);
    const overdue = await loans.one(u, loan.id);
    expect(overdue).toMatchObject({ status: 'overdue', lateFeeDue: '100.00', outstanding: '1150.00', nextInstallment: { seq: 2, amount: '1150.00', overdue: true } });

    const closed = await loans.repay(u, loan.id, 'full', late);
    expect(closed).toMatchObject({ status: 'repaid', outstanding: '0.00', nextInstallment: null });
    expect(closed.installments[1]).toMatchObject({ status: 'paid', paidLate: true });
    expect(balanceOf(money, 'INCOME:SYSTEM:FEES:LOAN:PKR')).toBeGreaterThanOrEqual(20_000n);
    const repaid = await eventsAbout(loan.id, Topics.loan.repaid);
    expect(repaid.map((r) => r.fullyRepaid)).toEqual([false, true]);
    expect(issue(await refusal(loans.repay(u, loan.id, 'installment', late)))).toBe('loan_repaid');

    // The score remembers the late installment.
    const after = await loans.eligibility(u, late);
    expect(after.factors.find((f) => f.key === 'late_installments')?.points).toBe(-20);
  });

  it('a repayment the wallet cannot cover is refused and changes nothing', async () => {
    const now = new Date();
    const u = customer(now);
    const loan = await loans.apply(u, { amount: '1000', acceptTerms: true }, now);
    money.balances.set(`LIABILITY:USER:${u}:PKR:AVAILABLE`, 100n);
    const e = await refusal(loans.repay(u, loan.id, 'full', now));
    expect(issue(e)).toBe('insufficient_funds');
    expect((await loans.one(u, loan.id))).toMatchObject({ status: 'active', outstanding: '1050.00', repayments: [{ status: 'failed' }] });
  });
});

describe('a loan, defaulted', () => {
  it('is written off 30 days after its due date (S41), blocks a new loan, and can still be repaid (S42)', async () => {
    const now = new Date();
    const u = customer(now);
    const loan = await loans.apply(u, { amount: '1000', acceptTerms: true }, now);
    const day61 = new Date(now.getTime() + 61 * DAY);
    await loans.markOverdue(day61);
    expect(await loans.defaultDue(day61)).toBeGreaterThanOrEqual(1);
    const d = await loans.one(u, loan.id);
    expect(d).toMatchObject({ status: 'defaulted', writtenOff: '1000.00', outstanding: '1250.00' });
    expect(d.installments.every((i) => i.status === 'written_off')).toBe(true);
    expect((await eventsAbout(loan.id, Topics.loan.defaulted))[0]).toMatchObject({ writtenOff: '1000.00', owed: '1250.00' });
    expect(balanceOf(money, 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR')).toBeLessThanOrEqual(-100_000n);

    const blocked = await loans.eligibility(u, day61);
    expect(blocked.eligible).toBe(false);
    expect(blocked.reasons).toEqual(expect.arrayContaining(['loan_in_default', 'open_loan']));
    expect(issue(await refusal(loans.apply(u, { amount: '1000', acceptTerms: true }, day61)))).toBe('open_loan');

    const lossBefore = balanceOf(money, 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR');
    const recovered = await loans.repay(u, loan.id, 'full', day61);
    expect(recovered).toMatchObject({ status: 'recovered', outstanding: '0.00', repayments: [{ afterWriteOff: true, status: 'posted', amount: '1250.00' }] });
    expect(balanceOf(money, 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR') - lossBefore).toBe(100_000n);
    const later = await loans.eligibility(u, day61);
    expect(later.factors.find((f) => f.key === 'past_default')?.points).toBe(-100);
    expect(later.reasons).not.toContain('open_loan');
  });

  it('an early write-off takes two reviewers — one asks with a note, another approves — and never the borrower', async () => {
    const now = new Date();
    const u = customer(now);
    const asker = newId();
    const approver = newId();
    const loan = await loans.apply(u, { amount: '1000', acceptTerms: true }, now);
    expect(issue(await refusal(loans.adminRequestWriteOff(asker, loan.id, 'Customer unreachable')))).toBe('loan_active');
    await loans.markOverdue(new Date(now.getTime() + 16 * DAY));
    expect(issue(await refusal(loans.adminRequestWriteOff(u, loan.id, 'Mine')))).toBe('own_loan');
    expect(issue(await refusal(loans.adminApproveWriteOff(approver, loan.id)))).toBe('no_write_off_request');

    // Asked: nothing posts, and the request is on the loan for the second reviewer.
    const lossBefore = balanceOf(money, 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR');
    const asked = await loans.adminRequestWriteOff(asker, loan.id, 'Customer unreachable');
    expect(asked).toMatchObject({ status: 'overdue', writeOffRequest: { requestedBy: asker, note: 'Customer unreachable' } });
    expect(balanceOf(money, 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR')).toBe(lossBefore);
    expect(issue(await refusal(loans.adminRequestWriteOff(approver, loan.id, 'Again')))).toBe('write_off_pending');
    expect(issue(await refusal(loans.adminApproveWriteOff(asker, loan.id)))).toBe('four_eyes');
    expect(issue(await refusal(loans.adminApproveWriteOff(u, loan.id)))).toBe('own_loan');

    // Withdrawn and asked again, then approved by someone else: S41 posts once.
    expect(await loans.adminCancelWriteOff(approver, loan.id)).toMatchObject({ status: 'overdue', writeOffRequest: null });
    await loans.adminRequestWriteOff(asker, loan.id, 'Customer unreachable');
    const done = await loans.adminApproveWriteOff(approver, loan.id);
    expect(done).toMatchObject({ status: 'defaulted', writtenOff: '1000.00', writeOffRequest: null });
    // The fake ledger reads an expense debit as a fall: Rs 1,000 written off.
    expect(balanceOf(money, 'EXPENSE:SYSTEM:LOSSES:LOANS:PKR') - lossBefore).toBe(-100_000n);
    expect(issue(await refusal(loans.adminApproveWriteOff(approver, loan.id)))).toBe('loan_defaulted');
    const [inst] = await db.db.select().from(loanInstallments).where(eq(loanInstallments.loanId, loan.id));
    expect(inst?.status).toBe('written_off');
    const p = await loans.portfolio({});
    expect(p.counts).toHaveProperty('defaulted');
    expect(p.receivable).toHaveProperty('expected');
  });
});
