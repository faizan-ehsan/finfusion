import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DomainError } from '@finfusion/dto';
import { MoneyClient } from '../../clients/money.client.js';
import { KycClient } from '../../clients/kyc.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { S3Client } from '../../storage/s3.client.js';
import { StatementsService } from '../statements.service.js';
import { monthBounds, taxYearBounds } from '../statements.math.js';
import { StatementsJob } from '../../jobs/statements.job.js';
import { and, eq } from 'drizzle-orm';
import { statementRuns, statements } from '../../db/schema.js';
import {
  closeEngagementDb,
  engagementDb,
  newId,
  startFakeKyc,
  startFakeMoney,
  startFakeProfile,
  startFakeS3,
  type EngagementHandleDb,
  type FakeKyc,
  type FakeMoney,
  type FakeProfile,
  type FakeS3,
} from '../../__tests__/integration/harness.js';

/**
 * Statements against real Postgres and a fake ledger with dated postings
 * (P7.4): the monthly e-statement's opening, lines and closing; the tax-year
 * summary's buckets, PDF and CSV; the proof-of-funds letter, its KYC rule and
 * its public verification; and that only the owner can download.
 */

let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let s3: FakeS3;
let db: EngagementHandleDb;
let svc: StatementsService;

beforeAll(async () => {
  [money, kyc, profile, s3] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile(), startFakeS3()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.S3_ENDPOINT = s3.url;
  db = await engagementDb();
  svc = new StatementsService(db, new MoneyClient(), new KycClient(), new ProfileClient(), new S3Client());
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), s3.close()]);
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

/** A posting on the person's wallet at a given time. */
function post(userId: string, sub: string, direction: 'DR' | 'CR', amountMinor: bigint, type: string, at: string) {
  money.log.push({ account: `LIABILITY:USER:${userId}:PKR:${sub}`, direction, amountMinor, type, entryId: randomUUID(), at: new Date(at) });
}

/** A customer with a September and an October in their PKR wallet. */
function person() {
  const handle = `@st${Math.floor(Math.random() * 1e9)}`;
  const userId = profile.add(handle, 'Ayesha Khan');
  post(userId, 'AVAILABLE', 'CR', 2_500_000n, 'demo_funding', '2026-09-10T10:00:00Z');
  post(userId, 'AVAILABLE', 'DR', 150_000n, 'bill_payment', '2026-10-02T06:00:00Z');
  post(userId, 'AVAILABLE', 'CR', 15_000n, 'reward_grant', '2026-10-02T06:00:05Z');
  post(userId, 'AVAILABLE', 'DR', 500_000n, 'savings_deposit', '2026-10-15T12:00:00Z');
  post(userId, 'SAVINGS:pocket1', 'CR', 500_000n, 'savings_deposit', '2026-10-15T12:00:00Z');
  post(userId, 'SAVINGS:pocket1', 'CR', 1_234n, 'savings_accrual', '2026-10-31T18:00:00Z');
  // 31 Oct 20:00 UTC is 1 Nov 01:00 in Pakistan: November's, not October's.
  post(userId, 'AVAILABLE', 'DR', 10_000n, 'p2p_transfer', '2026-10-31T20:00:00Z');
  return { userId };
}

describe('the dates', () => {
  it('a month and a tax year are Pakistan time; the tax year starts on 1 July', () => {
    expect(monthBounds('2026-10')).toEqual({ period: '2026-10', from: new Date('2026-09-30T19:00:00Z'), to: new Date('2026-10-31T19:00:00Z') });
    expect(taxYearBounds('2026')).toMatchObject({ period: 'FY2026-27', from: new Date('2026-06-30T19:00:00Z'), to: new Date('2027-06-30T19:00:00Z') });
    expect(() => monthBounds('2026-13')).toThrow(/YYYY-MM/);
  });
});

describe('the monthly e-statement', () => {
  it('opens, lists and closes from the ledger, in Pakistan months, as a PDF only its owner can download', async () => {
    const { userId } = person();
    const now = new Date('2026-11-08T10:00:00Z');
    const oct = await svc.generateMonthly(userId, { asset: 'pkr', month: '2026-10' }, now);
    expect(oct).toMatchObject({ kind: 'monthly', asset: 'PKR', period: '2026-10', opening: '25000.00', moneyIn: '150.00', moneyOut: '6500.00', closing: '18650.00', lines: 3 });
    const pdf = await svc.file(userId, oct.id);
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.body.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.body.toString('latin1')).toContain('Ayesha Khan');
    expect(pdf.body.toString('latin1')).toContain('Bill payment');
    expect((await refusal(svc.file(newId(), oct.id))).code).toBe('not_found');

    // November is to date; regenerating a month replaces it.
    const nov = await svc.generateMonthly(userId, { asset: 'PKR', month: '2026-11' }, now);
    expect(nov).toMatchObject({ opening: '18650.00', moneyOut: '100.00', closing: '18550.00', lines: 1 });
    const again = await svc.generateMonthly(userId, { asset: 'PKR', month: '2026-11' }, now);
    expect(again.id).toBe(nov.id);
    expect(issue(await refusal(svc.generateMonthly(userId, { asset: 'PKR', month: '2026-12' }, now)))).toBe('future');
    const list = await svc.list(userId, now);
    expect(list.data.filter((s) => s.kind === 'monthly')).toHaveLength(2);
    expect(list.months[0]).toBe('2026-11');
    expect(list.taxYears[0]).toMatchObject({ year: 2026, period: 'FY2026-27' });
  });
});

describe('the tax summary', () => {
  it('buckets the year across every sub-account, as a PDF and a CSV', async () => {
    const { userId } = person();
    const now = new Date('2026-11-08T10:00:00Z');
    const t = await svc.taxSummary(userId, { asset: 'PKR', year: '2026' }, now);
    expect(t).toMatchObject({ kind: 'tax_summary', period: 'FY2026-27', opening: '0.00', closing: '18550.00' });
    const names = Object.fromEntries(t.buckets.map((b) => [b.name, b]));
    expect(names['Profit on savings']).toMatchObject({ in: '12.34' });
    expect(names['Rewards and cashback']).toMatchObject({ in: '150.00' });
    expect(names['Welcome funds']).toMatchObject({ in: '25,000.00' });
    expect(names['Moves inside your wallet']).toMatchObject({ in: '5,000.00', out: '5,000.00' });
    const { csv, fileName } = await svc.taxSummaryCsv(userId, { asset: 'PKR', year: '2026' }, now);
    expect(fileName).toBe('finfusion-tax-summary-PKR-FY2026-27.csv');
    expect(csv).toContain('summary,Profit on savings,12.34,0.00,PKR');
    expect(csv.split('\r\n').filter((l) => l.includes('Bill payment'))).toHaveLength(1);
    expect(issue(await refusal(svc.taxSummary(userId, { asset: 'PKR', year: '2027' }, now)))).toBe('future');
  });
});

describe('the proof-of-funds letter', () => {
  it('is for verified customers, counts savings, and can be checked by anyone with its reference', async () => {
    const { userId } = person();
    const now = new Date('2026-11-08T10:00:00Z');
    expect(issue(await refusal(svc.proofOfFunds(userId, { asset: 'PKR' }, now)))).toBe('kyc_required');
    kyc.tiers.set(userId, 'tier1');
    const letter = await svc.proofOfFunds(userId, { asset: 'PKR', purpose: 'Visa application', addressee: 'Embassy' }, now);
    expect(letter).toMatchObject({ kind: 'proof_of_funds', moneyIn: '18550.00', moneyOut: '5012.34', closing: '23562.34', purpose: 'Visa application' });
    expect(letter.verificationCode).toMatch(/^PF-\d{4}-\d{4}$/);
    const pdf = (await svc.file(userId, letter.id)).body.toString('latin1');
    expect(pdf).toContain(letter.verificationCode!);
    expect(pdf).toContain('23,562.34 PKR');
    const checked = await svc.verify(letter.verificationCode!.toLowerCase());
    expect(checked).toEqual({ valid: true, reference: letter.verificationCode, holder: 'Ayesha K.', asset: 'PKR', total: '23,562.34', asOf: now.toISOString(), addressee: 'Embassy' });
    expect((await refusal(svc.verify('PF-0000-0000'))).code).toBe('not_found');
    // Letters are kept one by one.
    const second = await svc.proofOfFunds(userId, { asset: 'PKR' }, now);
    expect(second.id).not.toBe(letter.id);
  });
});

describe('the monthly run (M07 §1: statements generated by a scheduled worker)', () => {
  it('once a month closes, makes every moved wallet its statement — in batches, once, never over one already made', async () => {
    // This suite's own database outlives the run; start October afresh.
    await db.db.delete(statementRuns).where(eq(statementRuns.period, '2026-10'));
    const moved = person();
    const already = person();
    const quiet = profile.add(`@quiet${Math.floor(Math.random() * 1e9)}`, 'Bilal Ahmed');
    post(quiet, 'AVAILABLE', 'CR', 100_000n, 'demo_funding', '2026-09-01T10:00:00Z');
    const now = new Date('2026-11-05T10:00:00Z');
    const mine = await svc.generateMonthly(already.userId, { asset: 'PKR', month: '2026-10' }, now);

    expect(StatementsJob.closedMonth(now)).toBe('2026-10');
    // Pakistan time: 31 Oct 20:00 UTC is already 1 November there, so October has closed.
    expect(StatementsJob.closedMonth(new Date('2026-10-31T20:00:00Z'))).toBe('2026-10');
    expect(StatementsJob.closedMonth(new Date('2026-10-31T18:00:00Z'))).toBe('2026-09');

    const job = new StatementsJob(db, new MoneyClient(), svc);
    let last = null;
    for (let i = 0; i < 40; i++) {
      last = await job.tick(now);
      if (last?.finished) break;
    }
    expect(last?.finished).toBe(true);

    const monthly = (userId: string) =>
      db.db.select().from(statements).where(and(eq(statements.userId, userId), eq(statements.kind, 'monthly'), eq(statements.period, '2026-10')));
    const made = await monthly(moved.userId);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ asset: 'PKR', openingMinor: '2500000', closingMinor: '1865000' });
    // The one the person had already made is left exactly as it was.
    const kept = await monthly(already.userId);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.id).toBe(mine.id);
    // A wallet that did not move in October gets nothing.
    expect(await monthly(quiet)).toHaveLength(0);

    const [run] = await db.db.select().from(statementRuns).where(eq(statementRuns.period, '2026-10'));
    expect(run?.finishedAt).not.toBeNull();
    expect(run.generated).toBeGreaterThanOrEqual(1);
    expect(run.skipped).toBeGreaterThanOrEqual(1);
    // A finished month is never run again.
    expect(await job.tick(now)).toMatchObject({ period: '2026-10', generated: 0, finished: true });
    job.onModuleInit();
    job.onModuleDestroy();
  }, 60_000);
});
