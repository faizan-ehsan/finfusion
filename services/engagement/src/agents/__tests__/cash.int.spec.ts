import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { AgentsService } from '../agents.service.js';
import { CashService } from '../cash.service.js';
import { AgentReportsService } from '../agent-reports.service.js';
import { SandboxMobileMoneyGateway } from '../mobile-money.gateway.js';
import { MoneyClient } from '../../clients/money.client.js';
import { KycClient } from '../../clients/kyc.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { NotifyClient } from '../../clients/notify.client.js';
import { S3Client } from '../../storage/s3.client.js';
import { agentTransactions, outbox } from '../../db/schema.js';
import {
  balanceOf,
  closeEngagementDb,
  engagementDb,
  engagementMetrics,
  fund,
  newId,
  startFakeKyc,
  startFakeMoney,
  startFakeNotify,
  startFakePayments,
  startFakeProfile,
  startFakeS3,
  type EngagementHandleDb,
  type FakeKyc,
  type FakeMoney,
  type FakeNotify,
  type FakePayments,
  type FakeProfile,
  type FakeS3,
} from '../../__tests__/integration/harness.js';

/**
 * Cash at an agent (P7.2) against real Postgres and HTTP stand-ins: the
 * customer's code, the money S31 and S32 move (worked numbers from §3g), every
 * refusal, every way an operation ends, the outages between the steps — and
 * settlement, whose report reconciles the agent's own operations against the
 * ledger.
 */

let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let notify: FakeNotify;
let payments: FakePayments;
let s3: FakeS3;
let db: EngagementHandleDb;
let agentsSvc: AgentsService;
let cash: CashService;
let reports: AgentReportsService;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const png = () => ({ originalname: 'paper.png', mimetype: 'image/png', size: PNG.length, buffer: PNG });

beforeAll(async () => {
  [money, kyc, profile, notify, payments, s3] = await Promise.all([
    startFakeMoney(),
    startFakeKyc(),
    startFakeProfile(),
    startFakeNotify(),
    startFakePayments(),
    startFakeS3(),
  ]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.NOTIFICATION_SERVICE_URL = notify.url;
  process.env.PAYMENTS_SERVICE_URL = payments.url;
  process.env.S3_ENDPOINT = s3.url;
  db = await engagementDb();
  const metrics = engagementMetrics();
  agentsSvc = new AgentsService(db, new MoneyClient(), new KycClient(), new ProfileClient(), new S3Client(), metrics);
  cash = new CashService(db, agentsSvc, new KycClient(), new ProfileClient(), new PaymentsClient(), new SandboxMobileMoneyGateway(new NotifyClient()), metrics);
  reports = new AgentReportsService(db, agentsSvc, new ProfileClient());
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), notify.close(), payments.close(), s3.close()]);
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

const floatOf = (agentId: string) => balanceOf(money, `LIABILITY:AGENT:${agentId}:PKR:FLOAT`);
const commissionOf = (agentId: string) => balanceOf(money, `LIABILITY:AGENT:${agentId}:PKR:COMMISSION`);
const walletOf = (userId: string) => balanceOf(money, `LIABILITY:USER:${userId}:PKR:AVAILABLE`);

/** An application, complete and submitted, for `userId`. */
async function apply(userId: string, kind: 'agent' | 'super_agent') {
  kyc.tiers.set(userId, 'tier1');
  await agentsSvc.saveApplication(userId, {
    businessName: kind === 'super_agent' ? 'Lahore Cash Network' : 'Raza General Store',
    shopAddress: 'Shop 12, Main Bazaar, Model Town',
    city: 'Lahore',
    phone: '0300 1234567',
    requestedKind: kind,
  });
  for (const k of ['cnic_front', 'cnic_back', 'shop_photo']) await agentsSvc.addDocument(userId, k, png());
  return agentsSvc.submit(userId, 'tier1', true);
}

/** An approved agent with `float` rupees of float, topped up from the owner's own wallet. */
async function agentWithFloat(floatMinor: bigint, kind: 'agent' | 'super_agent' = 'agent') {
  const userId = newId();
  const view = await apply(userId, kind);
  await agentsSvc.decide(newId(), view.id, { decision: 'approve', kind });
  if (floatMinor > 0n) {
    fund(money, userId, 'PKR', floatMinor);
    await agentsSvc.topUp(userId, true, (Number(floatMinor) / 100).toFixed(2));
  }
  return { userId, agentId: view.id };
}

/** A sub-agent in a super-agent's network, approved, with float. */
async function subAgentWithFloat(floatMinor: bigint) {
  const sup = await agentWithFloat(0n, 'super_agent');
  const handle = `@sub${Math.floor(Math.random() * 1e9)}`;
  const userId = profile.add(handle, 'Sub Agent');
  await agentsSvc.invite(sup.userId, handle);
  const view = await apply(userId, 'agent');
  await agentsSvc.decide(newId(), view.id, { decision: 'approve' });
  fund(money, userId, 'PKR', floatMinor);
  await agentsSvc.topUp(userId, true, (Number(floatMinor) / 100).toFixed(2));
  return { sup, sub: { userId, agentId: view.id } };
}

/** A verified customer, reachable by a handle. */
function customer(tier = 'tier1', name = 'Ayesha Khan') {
  const handle = `@cust${Math.floor(Math.random() * 1e9)}`;
  const userId = profile.add(handle, name);
  kyc.tiers.set(userId, tier);
  return { handle, userId };
}

/** The code the customer's phone received for an operation (the last one sent). */
function codeFor(userId: string): string {
  const mine = notify.sent.filter((n) => n.userId === userId && n.templateKey.endsWith('_code'));
  return mine[mine.length - 1].vars.code;
}

async function row(id: string) {
  const [r] = await db.db.select().from(agentTransactions).where(eq(agentTransactions.id, id));
  return r;
}

async function eventsAbout(id: string) {
  const rows = await db.db.select().from(outbox);
  return rows.map((r) => r.payload as { type: string; payload: Record<string, unknown> }).filter((e) => e.payload.agentTxId === id || e.payload.settlementId === id);
}

describe('a cash-in (S31)', () => {
  it('waits for the customer’s code, then credits them and pays the agent 0.5% — in one entry', async () => {
    const a = await agentWithFloat(10_000_000n); // Rs 100,000
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '5000' });
    expect(started).toMatchObject({ kind: 'cash_in', status: 'awaiting_otp', customerLabel: 'Ayesha K.', amount: '5000.00', commission: '25.00', codeSent: true, attemptsLeft: 5 });
    expect(started.codeExpiresAt).not.toBeNull();
    const sentNote = notify.sent.find((n) => n.userId === c.userId && n.templateKey === 'agent.cashin_code')!;
    expect(sentNote.vars).toMatchObject({ amount: '5000.00', agentName: 'Raza General Store', minutes: '5' });
    expect(sentNote.vars.code).toMatch(/^\d{6}$/);
    // Stored only as a hash.
    expect((await row(started.id)).otpHash).not.toContain(sentNote.vars.code);
    expect(walletOf(c.userId)).toBe(0n);

    // A wrong code costs a try and moves nothing.
    const wrong = sentNote.vars.code === '000000' ? '111111' : '000000';
    const e = await refusal(cash.confirm(a.userId, started.id, wrong));
    expect(issue(e)).toBe('wrong_code');
    expect(e.message).toMatch(/4 tries left/);

    const done = await cash.confirm(a.userId, started.id, codeFor(c.userId));
    expect(done).toMatchObject({ status: 'posted', direction: 'out', amount: '5000.00' });
    expect(walletOf(c.userId)).toBe(500_000n);
    expect(floatOf(a.agentId)).toBe(9_500_000n);
    expect(commissionOf(a.agentId)).toBe(2_500n);
    expect(balanceOf(money, 'EXPENSE:SYSTEM:AGENT_COMMISSION:PKR')).toBeLessThan(0n);

    // The customer's feed has it, once; the completion event is in the outbox.
    await cash.flushFeed();
    expect(payments.rows.get(started.id)).toMatchObject({ kind: 'cash_in', status: 'completed', amountMinor: '500000', feeMinor: '0' });
    expect((await row(started.id)).feedRecordedAt).not.toBeNull();
    const events = await eventsAbout(started.id);
    expect(events.map((x) => x.type)).toEqual([Topics.agent.cashInCompleted]);
    expect(events[0].payload).toMatchObject({ customerUserId: c.userId, amount: '5000.00', fee: '0.00', commission: '25.00' });

    // Confirming again answers with the receipt and posts nothing more.
    const again = await cash.confirm(a.userId, started.id, codeFor(c.userId));
    expect(again.status).toBe('posted');
    expect(walletOf(c.userId)).toBe(500_000n);
  });

  it('is refused before any code is sent: over Rs 50,000, an unverified customer, or beyond the float', async () => {
    const a = await agentWithFloat(1_000_000n); // Rs 10,000
    const c = customer();
    expect(issue(await refusal(cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '50000.01' })))).toBe('per_operation_limit');
    const unverified = customer('tier0');
    expect(issue(await refusal(cash.start(a.userId, 'cash_in', { customer: unverified.handle, amount: '100' })))).toBe('customer_kyc_required');
    expect(issue(await refusal(cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '10000.01' })))).toBe('insufficient_float');
    const sentBefore = notify.sent.length;
    await refusal(cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '0' }));
    expect(notify.sent.length).toBe(sentBefore);
  });

  it('refuses the agent serving their own wallet', async () => {
    const handle = `@shop${Math.floor(Math.random() * 1e9)}`;
    const userId = profile.add(handle, 'Shop Owner');
    const view = await apply(userId, 'agent');
    await agentsSvc.decide(newId(), view.id, { decision: 'approve' });
    expect(issue(await refusal(cash.start(userId, 'cash_in', { customer: handle, amount: '100' })))).toBe('self');
  });

  it('counts Rs 100,000 per customer per day per direction — waiting operations included', async () => {
    const a = await agentWithFloat(10_000_000n);
    const c = customer();
    await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '50000' });
    await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '50000' });
    const e = await refusal(cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '1' }));
    expect(issue(e)).toBe('daily_customer_limit');
    expect(e.message).toMatch(/Rs 0\.00 is left today/);
    // The other direction has its own Rs 100,000.
    fund(money, c.userId, 'PKR', 100_000n);
    const out = await cash.start(a.userId, 'cash_out', { customer: c.handle, amount: '500' });
    expect(out.status).toBe('awaiting_otp');
  });

  it('a float spent between the code and the confirm is refused by the ledger, and the operation fails', async () => {
    const a = await agentWithFloat(1_000_000n); // Rs 10,000
    const c1 = customer();
    const c2 = customer();
    const first = await cash.start(a.userId, 'cash_in', { customer: c1.handle, amount: '8000' });
    const second = await cash.start(a.userId, 'cash_in', { customer: c2.handle, amount: '8000' });
    await cash.confirm(a.userId, first.id, codeFor(c1.userId));
    const e = await refusal(cash.confirm(a.userId, second.id, codeFor(c2.userId)));
    expect(issue(e)).toBe('insufficient_funds');
    expect(e.message).toMatch(/float is too low/);
    expect((await row(second.id)).status).toBe('failed');
    expect(walletOf(c2.userId)).toBe(0n);
    await cash.flushFeed();
    expect(payments.rows.has(second.id)).toBe(false);
  });
});

describe('a cash-out (S32)', () => {
  it('takes the amount and the 1.5% fee from the customer, refills the float, and splits the fee 60 / 10 / 30', async () => {
    const { sup, sub } = await subAgentWithFloat(1_000_000n);
    const c = customer();
    fund(money, c.userId, 'PKR', 1_000_000n); // Rs 10,000
    const started = await cash.start(sub.userId, 'cash_out', { customer: c.handle, amount: '5000' });
    expect(started).toMatchObject({ status: 'awaiting_otp', fee: '75.00', commission: '45.00', superAgentCommission: '7.50', total: '5075.00' });
    const note = notify.sent.filter((n) => n.userId === c.userId).pop()!;
    expect(note).toMatchObject({ templateKey: 'agent.cashout_code' });
    expect(note.vars).toMatchObject({ amount: '5000.00', fee: '75.00', total: '5075.00' });

    const done = await cash.confirm(sub.userId, started.id, codeFor(c.userId));
    expect(done.status).toBe('posted');
    expect(walletOf(c.userId)).toBe(1_000_000n - 507_500n);
    expect(floatOf(sub.agentId)).toBe(1_500_000n);
    expect(commissionOf(sub.agentId)).toBe(4_500n);
    expect(commissionOf(sup.agentId)).toBe(750n);
    // The customer's limits saw it first; it is completed in their feed.
    await cash.flushFeed();
    expect(payments.rows.get(started.id)).toMatchObject({ kind: 'cash_out', status: 'completed', amountMinor: '500000', feeMinor: '7500' });
    const ev = (await eventsAbout(started.id))[0];
    expect(ev.type).toBe(Topics.agent.cashOutCompleted);
    expect(ev.payload).toMatchObject({ fee: '75.00', commission: '45.00' });
  });

  it('charges at least Rs 15, and outside a network FinFusion keeps the super-agent’s 10%', async () => {
    const a = await agentWithFloat(0n);
    const c = customer();
    fund(money, c.userId, 'PKR', 100_000n);
    const started = await cash.start(a.userId, 'cash_out', { customer: c.handle, amount: '500' });
    expect(started).toMatchObject({ fee: '15.00', commission: '9.00', superAgentCommission: '0.00' });
    const feesBefore = balanceOf(money, 'INCOME:SYSTEM:FEES:AGENT:PKR');
    await cash.confirm(a.userId, started.id, codeFor(c.userId));
    expect(balanceOf(money, 'INCOME:SYSTEM:FEES:AGENT:PKR') - feesBefore).toBe(600n);
    expect(floatOf(a.agentId)).toBe(50_000n);
  });

  it('is refused by the customer’s limits after the code, and nothing moves', async () => {
    const a = await agentWithFloat(0n);
    const c = customer();
    fund(money, c.userId, 'PKR', 1_000_000n);
    const started = await cash.start(a.userId, 'cash_out', { customer: c.handle, amount: '1000' });
    payments.refuse.set(c.userId, { code: 'limit_exceeded', message: 'Daily limit for tier1 is $10,000.00.' });
    const e = await refusal(cash.confirm(a.userId, started.id, codeFor(c.userId)));
    payments.refuse.delete(c.userId);
    expect(e.code).toBe('limit_exceeded');
    expect((await row(started.id))).toMatchObject({ status: 'failed', failureCode: 'limit_exceeded' });
    expect(walletOf(c.userId)).toBe(1_000_000n);
  });

  it('a customer without the money is refused by the ledger, and their pending hold is released', async () => {
    const a = await agentWithFloat(0n);
    const c = customer();
    fund(money, c.userId, 'PKR', 100_000n); // Rs 1,000
    const started = await cash.start(a.userId, 'cash_out', { customer: c.handle, amount: '1000' }); // + Rs 15 fee
    const e = await refusal(cash.confirm(a.userId, started.id, codeFor(c.userId)));
    expect(issue(e)).toBe('insufficient_funds');
    expect((await row(started.id)).status).toBe('failed');
    await cash.flushFeed();
    expect(payments.rows.get(started.id)).toMatchObject({ status: 'failed' });
    expect(walletOf(c.userId)).toBe(100_000n);
  });
});

describe('the customer’s code', () => {
  it('five wrong codes cancel the operation; the right one is no use after that', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '100' });
    const right = codeFor(c.userId);
    const wrong = right === '999999' ? '888888' : '999999';
    for (let i = 0; i < 4; i++) expect(issue(await refusal(cash.confirm(a.userId, started.id, wrong)))).toBe('wrong_code');
    expect(issue(await refusal(cash.confirm(a.userId, started.id, wrong)))).toBe('too_many_attempts');
    expect(issue(await refusal(cash.confirm(a.userId, started.id, right)))).toBe('cash_canceled');
    expect(walletOf(c.userId)).toBe(0n);
    expect(issue(await refusal(cash.confirm(a.userId, started.id, 'abc')))).toBe('cash_canceled');
  });

  it('expires after five minutes — at the counter, or by the job', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    const one = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '100' });
    await db.db.update(agentTransactions).set({ otpExpiresAt: new Date(Date.now() - 1_000) }).where(eq(agentTransactions.id, one.id));
    expect(issue(await refusal(cash.confirm(a.userId, one.id, codeFor(c.userId))))).toBe('code_expired');
    expect((await row(one.id)).status).toBe('expired');

    const two = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '100' });
    expect(await cash.expireCodes(new Date(Date.now() + 10 * 60_000))).toBeGreaterThanOrEqual(1);
    expect((await row(two.id))).toMatchObject({ status: 'expired', failureCode: 'code_expired' });
  });

  it('a fresh code replaces the old one, three codes at most; a cancel ends it', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '100' });
    const first = codeFor(c.userId);
    const resent = await cash.resend(a.userId, started.id);
    expect(resent.codeSent).toBe(true);
    await cash.resend(a.userId, started.id);
    expect(issue(await refusal(cash.resend(a.userId, started.id)))).toBe('too_many_codes');
    const latest = codeFor(c.userId);
    if (latest !== first) expect(issue(await refusal(cash.confirm(a.userId, started.id, first)))).toBe('wrong_code');
    const canceled = await cash.cancel(a.userId, started.id);
    expect(canceled).toMatchObject({ status: 'canceled', failureCode: 'canceled_by_agent' });
    expect(issue(await refusal(cash.confirm(a.userId, started.id, latest)))).toBe('cash_canceled');
  });

  it('when the code cannot be sent the operation still waits, and the agent can send it again', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    notify.failNext.count = 1;
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '100' });
    expect(started).toMatchObject({ status: 'awaiting_otp', codeSent: false });
    const resent = await cash.resend(a.userId, started.id);
    expect(resent.codeSent).toBe(true);
    expect((await cash.confirm(a.userId, started.id, codeFor(c.userId))).status).toBe('posted');
  });

  it('only the agent who started it can see or confirm it', async () => {
    const a = await agentWithFloat(1_000_000n);
    const other = await agentWithFloat(1_000_000n);
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '100' });
    expect((await refusal(cash.confirm(other.userId, started.id, codeFor(c.userId)))).code).toBe('not_found');
    expect((await refusal(cash.one(other.userId, started.id))).code).toBe('not_found');
  });
});

describe('outages between the steps', () => {
  it('the ledger down at confirm: the operation stays pending, and the job posts it once, with its event', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '1000' });
    money.failNext.count = 1;
    money.failNext.status = 503;
    await expect(cash.confirm(a.userId, started.id, codeFor(c.userId))).rejects.toThrow();
    expect((await row(started.id)).status).toBe('pending');
    const later = new Date(Date.now() + 10 * 60_000);
    await agentsSvc.reconcile(later, (r) => agentsSvc.rebuildEntry(r));
    expect((await row(started.id)).status).toBe('posted');
    expect(walletOf(c.userId)).toBe(100_000n);
    expect((await eventsAbout(started.id)).map((e) => e.type)).toEqual([Topics.agent.cashInCompleted]);
    await cash.syncFeed(later);
    await cash.flushFeed();
    expect(payments.rows.get(started.id)).toMatchObject({ status: 'completed' });
  });

  it('a reply lost after the ledger wrote: the job finds the same entry, never a second one', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '1000' });
    money.failNext.count = 1;
    money.failNext.lostReply = true;
    await expect(cash.confirm(a.userId, started.id, codeFor(c.userId))).rejects.toThrow();
    money.failNext.lostReply = false;
    await agentsSvc.reconcile(new Date(Date.now() + 10 * 60_000), (r) => agentsSvc.rebuildEntry(r));
    expect(walletOf(c.userId)).toBe(100_000n);
    expect(floatOf(a.agentId)).toBe(900_000n);
  });

  it('payments down after the ledger posted: the money has moved, and the feed catches up from the job', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer();
    const started = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '1000' });
    payments.down.value = true;
    const done = await cash.confirm(a.userId, started.id, codeFor(c.userId));
    // The feed notice goes out after the answer; let it meet the outage.
    await cash.flushFeed();
    payments.down.value = false;
    expect(done.status).toBe('posted');
    expect((await row(started.id)).feedRecordedAt).toBeNull();
    expect(await cash.syncFeed(new Date(Date.now() + 60_000))).toBeGreaterThanOrEqual(1);
    expect(payments.rows.get(started.id)).toMatchObject({ status: 'completed' });
    expect((await row(started.id)).feedRecordedAt).not.toBeNull();
  });

  it('payments down at a cash-out’s confirm: nothing moves, and the same code works once it is back', async () => {
    const a = await agentWithFloat(0n);
    const c = customer();
    fund(money, c.userId, 'PKR', 1_000_000n);
    const started = await cash.start(a.userId, 'cash_out', { customer: c.handle, amount: '1000' });
    payments.down.value = true;
    await expect(cash.confirm(a.userId, started.id, codeFor(c.userId))).rejects.toThrow(/Payments unavailable/);
    payments.down.value = false;
    expect((await row(started.id)).status).toBe('awaiting_otp');
    expect((await cash.confirm(a.userId, started.id, codeFor(c.userId))).status).toBe('posted');
  });
});

describe('settlement (S35) and the reconciliation', () => {
  it('pays all commission and the float asked for to the owner’s wallet; the report reconciles before and after', async () => {
    const { sup, sub } = await subAgentWithFloat(2_000_000n);
    const c = customer();
    fund(money, c.userId, 'PKR', 2_000_000n);
    const cin = await cash.start(sub.userId, 'cash_in', { customer: c.handle, amount: '4000' });
    await cash.confirm(sub.userId, cin.id, codeFor(c.userId));
    const cout = await cash.start(sub.userId, 'cash_out', { customer: c.handle, amount: '2000' });
    await cash.confirm(sub.userId, cout.id, codeFor(c.userId));
    // Commission: 0.5% of 4,000 = 20.00; 60% of the 30.00 fee = 18.00.
    expect(commissionOf(sub.agentId)).toBe(3_800n);

    const before = await reports.settlement(sub.userId, {});
    expect(before.reconciliation).toMatchObject({ matches: true, inFlight: 0 });
    expect(before.reconciliation.float).toMatchObject({ ledger: '18000.00', expected: '18000.00', difference: '0.00' });
    expect(before.commission).toMatchObject({ own: '38.00', total: '38.00' });
    expect(before.activity.cashIn).toEqual({ count: 1, amount: '4000.00' });
    expect(before.activity.cashOut).toMatchObject({ count: 1, amount: '2000.00', fees: '30.00' });

    expect((await refusal(cash.settle(sub.userId, false, {}))).code).toBe('step_up_required');
    expect(issue(await refusal(cash.settle(sub.userId, true, { float: '18000.01' })))).toBe('insufficient_float');
    const walletBefore = walletOf(sub.userId);
    const settled = await cash.settle(sub.userId, true, { float: '1000' });
    expect(settled).toMatchObject({ kind: 'settlement', status: 'posted', amount: '1038.00', commission: '38.00' });
    expect(walletOf(sub.userId) - walletBefore).toBe(103_800n);
    expect(commissionOf(sub.agentId)).toBe(0n);
    expect(floatOf(sub.agentId)).toBe(1_700_000n);
    const ev = (await eventsAbout(settled.id))[0];
    expect(ev).toMatchObject({ type: Topics.agent.settled, payload: { commission: '38.00', float: '1000.00', total: '1038.00' } });

    const after = await reports.settlement(sub.userId, {});
    expect(after.reconciliation.matches).toBe(true);
    expect(after.period.lastSettlementAt).not.toBeNull();
    expect(after.settlements[0]).toMatchObject({ commissionPart: '38.00', floatPart: '1000.00' });
    expect(issue(await refusal(cash.settle(sub.userId, true, {})))).toBe('nothing_to_settle');

    // The super-agent's 10% of the 30.00 fee is theirs, and reconciles too.
    expect(commissionOf(sup.agentId)).toBe(300n);
    const net = await reports.settlement(sup.userId, {});
    expect(net.commission.network).toBe('3.00');
    expect(net.reconciliation.matches).toBe(true);
  });

  it('a ledger balance the operations do not explain is shown as a difference', async () => {
    const a = await agentWithFloat(1_000_000n);
    // Money that arrived outside any operation of this agent's.
    money.balances.set(`LIABILITY:AGENT:${a.agentId}:PKR:FLOAT`, floatOf(a.agentId) + 100n);
    const r = await reports.settlement(a.userId, {});
    expect(r.reconciliation).toMatchObject({ matches: false, float: { difference: '1.00' } });
  });
});

describe('what the agent reads', () => {
  it('commissions name the source — own or network — with a breakdown and a projection labelled as one', async () => {
    const { sup, sub } = await subAgentWithFloat(1_000_000n);
    const c = customer();
    fund(money, c.userId, 'PKR', 1_000_000n);
    const op = await cash.start(sub.userId, 'cash_out', { customer: c.handle, amount: '5000' });
    await cash.confirm(sub.userId, op.id, codeFor(c.userId));
    const mine = await reports.commissions(sub.userId, {});
    expect(mine.data[0]).toMatchObject({ source: 'own', earned: '45.00', kind: 'cash_out' });
    const theirs = await reports.commissions(sup.userId, {});
    expect(theirs.data[0]).toMatchObject({ source: 'network', earned: '7.50', servedBy: { agentId: sub.agentId } });
    expect(theirs.summary).toMatchObject({ allTime: '7.50', last7Days: '7.50', projected30Days: '32.14' });
  });

  it('the dashboard counts today; customers are listed by masked name; the CSV cannot be a formula', async () => {
    const a = await agentWithFloat(1_000_000n);
    const c = customer('tier1', '=HYPERLINK Evil');
    const op = await cash.start(a.userId, 'cash_in', { customer: c.handle, amount: '250' });
    await cash.confirm(a.userId, op.id, codeFor(c.userId));
    const dash = await reports.dashboard(a.userId);
    expect(dash.today.cashIn).toEqual({ count: 1, amount: '250.00' });
    expect(dash.float).toBe('9750.00');
    const list = await reports.customers(a.userId, {});
    expect(list.data[0]).toMatchObject({ customerUserId: c.userId, customerLabel: '=HYPERLINK E.', cashIns: 1, cashedIn: '250.00' });
    const csv = await reports.exportCsv(a.userId);
    expect(csv).toContain("'=HYPERLINK E.");
    expect(csv.split('\r\n')[0]).toMatch(/^id,created_at/);
    const series = await reports.reports(a.userId, { days: '7' });
    expect(series.series).toHaveLength(7);
    expect(series.totals).toMatchObject({ cashIn: '250.00', operations: 1, commission: '1.25' });
  });

  it('a lookup shows a masked name and whether the customer can be served', async () => {
    const a = await agentWithFloat(0n);
    const c = customer('tier0', 'Bilal Ahmed');
    expect(await cash.lookup(a.userId, c.handle)).toEqual({ customerLabel: 'Bilal A.', eligible: false, reason: 'customer_kyc_required' });
    const rows = (await db.db.execute(sql`SELECT 1 FROM engagement.agent_transactions WHERE customer_user_id = ${c.userId}::uuid`)) as unknown as unknown[];
    expect(rows).toHaveLength(0);
  });
});
