import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { coa } from '@finfusion/ledger-kit';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import {
  auditLog,
  debtRecoveries,
  merchantDebts,
  merchantEvents,
  merchants,
  outbox,
  payments,
  refunds as refundsTable,
  settlements,
  withdrawals as withdrawalsTable,
} from '../../db/schema.js';
import { CheckoutSettingsService } from '../../acquiring/settings.service.js';
import { CheckoutSessionsService } from '../../acquiring/sessions.service.js';
import { CustomersService } from '../../acquiring/customers.service.js';
import { SandboxClock } from '../../acquiring/sandbox-clock.js';
import { AcquiringService } from '../../acquiring/acquiring.service.js';
import { RefundsService } from '../../acquiring/refunds.service.js';
import { InvoicesService } from '../../invoicing/invoices.service.js';
import { SettlementService } from '../settlement.service.js';
import { WithdrawalsService } from '../withdrawals.service.js';
import { StatementsService } from '../statements.service.js';
import { nextRunAt } from '../math.js';
import {
  balanceOf,
  closeMerchantDb,
  fund,
  merchantDb,
  merchantMetrics,
  newId,
  startFakeCard,
  startFakeKyc,
  startFakeMoney,
  startFakePayments,
  startFakeProfile,
  type FakeCard,
  type FakeKyc,
  type FakeMoney,
  type FakePayments,
  type FakeProfile,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

/**
 * Settlement end to end (P6.7): T+2 runs on the sandbox clock, reserves
 * released after 90 days, debts repaid before anything is paid out, the ledger
 * reconciled against the payments behind it, withdrawals to the owner's wallet,
 * and the statement that adds it all up — each against posting schemes §3f's
 * worked numbers, to the cent.
 *
 * Every run here is scoped to the test's own businesses: the database is shared
 * with the dev stack, and settling its payments against this file's fake ledger
 * would mark real money settled that never moved.
 */

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let pay: FakePayments;
let card: FakeCard;
let merchantsSvc: MerchantsService;
let sessions: CheckoutSessionsService;
let acquiring: AcquiringService;
let refunds: RefundsService;
let invoices: InvoicesService;
let settlement: SettlementService;
let withdrawals: WithdrawalsService;
let statements: StatementsService;
let clock: SandboxClock;

beforeAll(async () => {
  [money, kyc, profile, pay, card] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile(), startFakePayments(), startFakeCard()]);
  // 3-D Secure is P6.3's subject; here a card payment simply succeeds.
  card.threeDsFloor.minor = 1_000_000_00n;
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.PAYMENTS_SERVICE_URL = pay.url;
  process.env.CARD_SERVICE_URL = card.url;
  db = await merchantDb();
  const moneyClient = new MoneyClient();
  const metrics = merchantMetrics();
  const settings = new CheckoutSettingsService(db);
  const customersSvc = new CustomersService(db, new ProfileClient());
  clock = new SandboxClock();
  merchantsSvc = new MerchantsService(db, new MerchantAccess(db), moneyClient, new KycClient());
  sessions = new CheckoutSessionsService(db, moneyClient, settings, metrics);
  acquiring = new AcquiringService(db, moneyClient, new PaymentsClient(), new CardClient(), customersSvc, sessions, clock, metrics);
  refunds = new RefundsService(db, moneyClient, new PaymentsClient(), new CardClient(), metrics);
  invoices = new InvoicesService(db, moneyClient, customersSvc, sessions, settings, clock);
  settlement = new SettlementService(db, moneyClient, clock, metrics);
  withdrawals = new WithdrawalsService(db, moneyClient, new PaymentsClient(), metrics);
  statements = new StatementsService(db, moneyClient);
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close()]);
  await closeMerchantDb();
});

type Shop = typeof merchants.$inferSelect;

async function shop(opts: { live?: boolean } = {}): Promise<Shop> {
  const owner = newId();
  const created = await merchantsSvc.create(owner, { displayName: 'Settle & Co', country: 'PK' });
  if (opts.live !== false) {
    await db.db
      .update(merchants)
      .set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date(), vatNumber: 'NTN 1234567-8' })
      .where(eq(merchants.id, created.id));
  }
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
}

async function paid(m: Shop, method: 'wallet' | 'card', amount = '100.00', mode: 'live' | 'test' = 'live') {
  const s = await sessions.create(m, mode, { amount, asset: 'USD' }, { source: 'api', createdBy: { kind: 'system', id: null } });
  if (mode === 'test') {
    await acquiring.testPay(s.id, { method, outcome: 'succeed' });
  } else {
    const userId = newId();
    fund(money, userId, 'USD', 1_000_00n);
    const c = { userId, tier: 'tier1', stepUp: false };
    if (method === 'wallet') await acquiring.pay(s.id, c, { method });
    else await acquiring.pay(s.id, c, { method, cardId: card.add(userId).cardId });
  }
  const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
  expect(p.status).toBe('succeeded');
  return p;
}

/** Moves these payments' settlement and reserve dates `days` sandbox days into the past. */
async function rewind(ids: string[], days: number) {
  const ms = days * clock.dayLengthSeconds * 1000;
  await db.db
    .update(payments)
    .set({
      settleAfter: sql`${payments.settleAfter} - make_interval(secs => ${ms / 1000})`,
      reserveReleaseAfter: sql`${payments.reserveReleaseAfter} - make_interval(secs => ${ms / 1000})`,
    })
    .where(inArray(payments.id, ids));
}

const run = (m: Shop, now = new Date()) => settlement.runDue(now, { merchantIds: [m.id] });

async function runsOf(m: Shop) {
  return db.db.select().from(settlements).where(eq(settlements.merchantId, m.id)).orderBy(asc(settlements.createdAt));
}

const acct = (m: Shop, bucket: 'PENDING_SETTLEMENT' | 'SETTLED' | 'RESERVE') => balanceOf(money, coa.merchant(m.id, 'USD', bucket).code);

async function envelopes(topic: string, key: string, id: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic));
  return rows.map((r) => r.payload as { payload: Record<string, unknown> }).filter((e) => e.payload[key] === id);
}

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

const owner = (m: Shop, stepUp = true) => ({ userId: m.ownerUserId, stepUp });

describe('the T+2 schedule', () => {
  it('settles nothing before T+2, then the day’s payments in one run — §3f’s numbers to the cent', async () => {
    const m = await shop();
    const w = await paid(m, 'wallet');
    const c = await paid(m, 'card');
    expect(acct(m, 'PENDING_SETTLEMENT')).toBe(175_30n);

    expect(await run(m)).toMatchObject({ built: 0 });
    expect(await runsOf(m)).toHaveLength(0);

    await rewind([w.id, c.id], 2);
    expect(await run(m)).toMatchObject({ built: 1, completed: 1 });
    const [s] = await runsOf(m);
    const view = await settlement.get(m.id, 'live', s.id);
    expect(view).toMatchObject({
      status: 'completed',
      trigger: 'schedule',
      paymentCount: 2,
      releaseCount: 0,
      gross: '200.00',
      fees: '4.70',
      reserveHeld: '20.00',
      adjustments: '0.00',
      settled: '175.30',
      recovered: { total: '0.00', disputeLosses: '0.00', disputeFees: '0.00' },
      reserveReleased: '0.00',
      net: '175.30',
      daySeconds: clock.dayLengthSeconds,
      accelerated: true,
    });
    expect(view.entryId).toBeTruthy();
    expect(view.payments.data.map((l) => [l.method, l.settled]).sort()).toEqual([
      ['card', '86.80'],
      ['wallet', '88.50'],
    ]);

    // S23 moved exactly that, once: pending to available, the reserve untouched.
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'SETTLED'), acct(m, 'RESERVE')]).toEqual([0n, 175_30n, 20_00n]);
    expect(money.received.filter((e) => e.idempotencyKey === `merchant-settle:${s.id}`)).toHaveLength(1);
    const rows = await db.db.select().from(payments).where(inArray(payments.id, [w.id, c.id]));
    for (const p of rows) expect(p).toMatchObject({ settlementId: s.id, pendingRemainingMinor: '0' });

    // The integration hears of it, and the bus carries the contract's arithmetic.
    const events = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, s.id));
    expect(events.map((e) => e.type)).toEqual(['settlement.completed']);
    const [env] = await envelopes(Topics.settlement.completed, 'settlementId', s.id);
    expect(validateEvent(Topics.settlement.completed, env)).toEqual({ ok: true });
    expect(env.payload).toMatchObject({ merchantName: 'Settle & Co', ownerUserId: m.ownerUserId, net: '175.30', paymentCount: 2 });

    // One run a day: the same day again builds nothing.
    expect(await run(m)).toMatchObject({ built: 0 });
    expect(await runsOf(m)).toHaveLength(1);

    const bal = await settlement.balance(m.id, 'live');
    expect(bal.balances).toEqual([
      expect.objectContaining({
        asset: 'USD',
        source: 'ledger',
        available: '175.30',
        withdrawable: '175.30',
        pending: '0.00',
        reserve: '20.00',
        reconciliation: expect.objectContaining({ status: 'ok' }),
      }),
    ]);
  });

  it('means the day, not the minute: due later today settles in today’s run; due tomorrow waits', async () => {
    const m = await shop();
    const today = await paid(m, 'wallet', '50.00');
    const tomorrow = await paid(m, 'wallet', '60.00');
    const now = new Date();
    const next = nextRunAt(now, clock.dayLengthSeconds * 1000);
    await db.db.update(payments).set({ settleAfter: new Date(next.getTime() - 1) }).where(eq(payments.id, today.id));
    await db.db.update(payments).set({ settleAfter: new Date(next.getTime() + 1) }).where(eq(payments.id, tomorrow.id));

    expect(await run(m, now)).toMatchObject({ built: 1 });
    const [p1, p2] = await Promise.all([
      db.db.select().from(payments).where(eq(payments.id, today.id)),
      db.db.select().from(payments).where(eq(payments.id, tomorrow.id)),
    ]);
    expect(p1[0].settledAt).not.toBeNull();
    expect(p2[0].settledAt).toBeNull();

    const bal = await settlement.balance(m.id, 'live', now);
    const usd = bal.balances[0];
    expect(usd.settling[0]).toMatchObject({ on: next.toISOString(), payments: 1, amount: '53.10' });
    expect(bal.nextRunAt).toBe(next.toISOString());
  });

  it('settles only what a refund left — the 35.40 it drew is an adjustment, not money settled twice', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await refunds.create(m, 'live', { paymentId: p.id, amount: '40.00' }, { kind: 'api_key', id: newId() });
    await rewind([p.id], 2);
    await run(m);
    const [s] = await runsOf(m);
    expect(settlementView(s)).toMatchObject({ gross: '100.00', fees: '1.50', reserveHeld: '10.00', adjustments: '35.40', settled: '53.10', net: '53.10' });
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'SETTLED')]).toEqual([0n, 53_10n]);
  });

  it('settles a fully refunded payment as an adjustment, posting nothing', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await refunds.create(m, 'live', { paymentId: p.id }, { kind: 'api_key', id: newId() });
    await rewind([p.id], 2);
    const before = money.received.length;
    await run(m);
    const [s] = await runsOf(m);
    expect(s).toMatchObject({ status: 'completed', settledMinor: '0', adjustmentsMinor: '8850', netMinor: '0', entryId: null });
    expect(money.received.length).toBe(before);
  });

  it('lets a payment with a refund in flight wait for the next run, then settles it', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    card.down.set('refund', 1);
    const r = await refunds.create(m, 'live', { paymentId: p.id, amount: '20.00' }, { kind: 'api_key', id: newId() });
    expect(r.status).toBe('processing');
    await rewind([p.id], 2);

    expect(await run(m)).toMatchObject({ built: 0 });
    const inFlight = await settlement.balance(m.id, 'live');
    expect(inFlight.balances[0].reconciliation).toMatchObject({ status: 'in_flight' });

    await db.db.update(refundsTable).set({ nextAttemptAt: new Date(0) }).where(eq(refundsTable.id, r.id));
    await refunds.reconcile();
    expect((await db.db.select().from(refundsTable).where(eq(refundsTable.id, r.id)))[0].status).toBe('succeeded');

    expect(await run(m)).toMatchObject({ built: 1 });
    const [s] = await runsOf(m);
    // 20.00 of a 100.00 card payment: 0.64 fee back, 2.00 reserve, 17.36 from pending — left 69.44.
    expect(settlementView(s)).toMatchObject({ adjustments: '17.36', settled: '69.44' });
    expect(acct(m, 'PENDING_SETTLEMENT')).toBe(0n);
    expect((await settlement.balance(m.id, 'live')).balances[0].reconciliation).toMatchObject({ status: 'ok' });
  });
});

describe('the rolling reserve', () => {
  it('releases each payment’s reserve after 90 days as its own S24, with what refunds left of it', async () => {
    const m = await shop();
    const a = await paid(m, 'wallet');
    const b = await paid(m, 'wallet');
    await refunds.create(m, 'live', { paymentId: b.id, amount: '40.00' }, { kind: 'api_key', id: newId() });
    await rewind([a.id, b.id], 90);
    await run(m);
    const [s] = await runsOf(m);
    // a: 10.00 released; b: 6.00 left after the refund drew 4.00.
    expect(settlementView(s)).toMatchObject({ paymentCount: 2, releaseCount: 2, reserveReleased: '16.00', settled: '141.60', net: '157.60' });
    expect([acct(m, 'RESERVE'), acct(m, 'SETTLED')]).toEqual([0n, 157_60n]);
    for (const id of [a.id, b.id]) expect(money.received.filter((e) => e.idempotencyKey === `merchant-reserve-release:${id}`)).toHaveLength(1);
    const detail = await settlement.get(m.id, 'live', s.id);
    expect(detail.releases.data.map((l) => l.released).sort()).toEqual(['10.00', '6.00']);
  });
});

describe('debts', () => {
  async function debt(m: Shop, kind: 'dispute_loss' | 'dispute_fee', minor: bigint, mode: 'live' | 'test' = 'live') {
    const [d] = await db.db
      .insert(merchantDebts)
      .values({ merchantId: m.id, mode, asset: 'USD', kind, sourceId: newId(), amountMinor: minor.toString() })
      .returning();
    return d;
  }

  it('repays them before anything is paid out — §3f S23: 20.00 of losses and a 15.00 fee out of 88.50', async () => {
    const m = await shop();
    const fee = await debt(m, 'dispute_fee', 15_00n);
    const loss = await debt(m, 'dispute_loss', 20_00n);
    const p = await paid(m, 'wallet');
    await rewind([p.id], 2);
    await run(m);
    const [s] = await runsOf(m);
    expect(settlementView(s)).toMatchObject({ settled: '88.50', recovered: { total: '35.00', disputeLosses: '20.00', disputeFees: '15.00' }, net: '53.50' });
    expect(acct(m, 'SETTLED')).toBe(53_50n);
    expect(balanceOf(money, coa.losses('DISPUTES', 'USD').code)).toBe(20_00n);
    const s23 = money.received.find((e) => e.idempotencyKey === `merchant-settle:${s.id}`)!;
    expect(s23.postings).toContainEqual({ account: coa.losses('DISPUTES', 'USD').code, direction: 'CR', amountMinor: '2000' });

    const closed = await db.db.select().from(merchantDebts).where(inArray(merchantDebts.id, [fee.id, loss.id]));
    for (const d of closed) expect(d.recoveredAt).not.toBeNull();
    const lines = await db.db.select().from(debtRecoveries).where(eq(debtRecoveries.settlementId, s.id));
    expect(lines.map((l) => l.amountMinor).sort()).toEqual(['1500', '2000']);
    expect((await settlement.get(m.id, 'live', s.id)).recoveries.map((r) => [r.kind, r.amount])).toEqual([
      ['dispute_fee', '15.00'],
      ['dispute_loss', '20.00'],
    ]);
  });

  it('repays what it can, and holds the rest back from withdrawal until the next run', async () => {
    const m = await shop();
    const big = await debt(m, 'dispute_loss', 100_00n);
    const p = await paid(m, 'wallet');
    await rewind([p.id], 90);
    await run(m);
    const [s] = await runsOf(m);
    // 88.50 settled, all of it to the debt; the 10.00 reserve released on top.
    expect(settlementView(s)).toMatchObject({ settled: '88.50', recovered: { total: '88.50' }, reserveReleased: '10.00', net: '10.00' });
    const [d] = await db.db.select().from(merchantDebts).where(eq(merchantDebts.id, big.id));
    expect(d).toMatchObject({ recoveredMinor: '8850', recoveredAt: null });

    const usd = (await settlement.balance(m.id, 'live')).balances[0];
    expect(usd).toMatchObject({ available: '10.00', withdrawable: '0.00', owed: { total: '11.50' } });
    const e = await refusal(withdrawals.create(m, owner(m), { asset: 'USD', amount: '5.00' }));
    expect(e.code).toBe('insufficient_funds');
    expect(e.message).toMatch(/11\.50 USD is held to repay/);
  });
});

describe('a ledger that fails', () => {
  it('leaves the run pending, and the retry posts it exactly once — even when the first post landed', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await rewind([p.id], 2);
    money.failNext.count = 1;
    money.failNext.lostReply = true;
    await run(m);
    const [pending] = await runsOf(m);
    expect(pending).toMatchObject({ status: 'pending', attempts: 1 });
    expect(pending.lastError).toBeTruthy();
    expect((await settlement.balance(m.id, 'live')).balances[0].reconciliation).toMatchObject({ status: 'in_flight' });

    expect(await settlement.resumePending(new Date(Date.now() + 60_000), { merchantIds: [m.id] })).toBe(1);
    const [done] = await runsOf(m);
    expect(done).toMatchObject({ status: 'completed', lastError: null });
    expect(acct(m, 'SETTLED')).toBe(88_50n);
    const posts = money.received.filter((e) => e.idempotencyKey === `merchant-settle:${done.id}`);
    expect(posts).toHaveLength(2);
    expect(money.entries.get(`merchant-settle:${done.id}`)).toBe(done.entryId);
    money.failNext.lostReply = false;
  });

  it('treats a refusal as a broken invariant, not an outage: pending, loud, and retried slowly', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await rewind([p.id], 2);
    money.failNext.count = 1;
    money.failNext.status = 422;
    await run(m);
    money.failNext.status = 503;
    const [s] = await runsOf(m);
    expect(s).toMatchObject({ status: 'pending', attempts: 1 });
    expect(s.lastError).toMatch(/Unprocessable/);
    // Ten minutes, not five seconds: the ledger will say the same thing again.
    expect(s.nextAttemptAt!.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(await settlement.resumePending(new Date(), { merchantIds: [m.id] })).toBe(0);
    expect(await settlement.resumePending(new Date(Date.now() + 11 * 60_000), { merchantIds: [m.id] })).toBe(1);
    expect(acct(m, 'SETTLED')).toBe(88_50n);
  });
});

describe('test mode', () => {
  it('settles on demand, posts nothing, and keeps the sandbox’s own books', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet', '100.00', 'test');
    const before = money.received.length;

    const out = await settlement.testRun(m, 'test', {});
    expect(out.data).toHaveLength(1);
    expect(out.data[0]).toMatchObject({ mode: 'test', trigger: 'test', status: 'completed', settled: '88.50', net: '88.50', entryId: null });
    expect(money.received.length).toBe(before);
    expect((await db.db.select().from(payments).where(eq(payments.id, p.id)))[0].settledAt).not.toBeNull();

    const usd = (await settlement.balance(m.id, 'test')).balances[0];
    expect(usd).toMatchObject({ source: 'sandbox', available: '88.50', withdrawable: '0.00', reserve: '10.00', reconciliation: null });

    // Nothing left to settle; then the reserve, when asked.
    expect((await settlement.testRun(m, 'test', {})).data).toHaveLength(0);
    const released = await settlement.testRun(m, 'test', { includeReserve: true });
    expect(released.data[0]).toMatchObject({ paymentCount: 0, releaseCount: 1, reserveReleased: '10.00', net: '10.00' });

    expect((await refusal(settlement.testRun(m, 'live', {}))).details).toEqual([{ field: 'mode', issue: 'test_mode_only' }]);
    expect((await refusal(settlement.testRun(m, 'test', { asset: 'dollars' }))).details).toEqual([{ field: 'asset', issue: 'malformed' }]);
  });

  it('refuses a test refund the sandbox balance cannot cover, as live would', async () => {
    const m = await shop();
    await db.db.insert(merchantDebts).values({ merchantId: m.id, mode: 'test', asset: 'USD', kind: 'dispute_loss', sourceId: newId(), amountMinor: '5000' });
    const p = await paid(m, 'wallet', '100.00', 'test');
    await settlement.testRun(m, 'test', {});
    // 88.50 settled, 50.00 of it repaid: 38.50 available. A full refund needs 88.50 of it.
    const e = await refusal(refunds.create(m, 'test', { paymentId: p.id }, { kind: 'api_key', id: newId() }));
    expect(e.code).toBe('insufficient_funds');
    expect(e.message).toMatch(/50\.00 USD short/);
    // 30.00 fits: 0.45 fee back, 3.00 reserve, 26.55 from available.
    const ok = await refunds.create(m, 'test', { paymentId: p.id, amount: '30.00' }, { kind: 'api_key', id: newId() });
    expect(ok).toMatchObject({ status: 'succeeded', drawnFrom: { settled: '26.55' } });
    expect((await settlement.balance(m.id, 'test')).balances[0].available).toBe('11.95');
  });
});

describe('withdrawals (S29)', () => {
  async function settledShop(amount = '100.00') {
    const m = await shop();
    const p = await paid(m, 'wallet', amount);
    await rewind([p.id], 2);
    await run(m);
    return m;
  }

  it('moves available money to the owner’s own wallet, tells their feed, and records who did it', async () => {
    const m = await settledShop();
    const w = await withdrawals.create(m, owner(m), { asset: 'USD', amount: '50.00' });
    expect(w).toMatchObject({ status: 'succeeded', amount: '50.00', destination: 'owner_wallet', failure: null });
    expect(acct(m, 'SETTLED')).toBe(38_50n);
    expect(balanceOf(money, `LIABILITY:USER:${m.ownerUserId}:USD:AVAILABLE`)).toBe(50_00n);
    expect(pay.withdrawals.get(w.id)).toMatchObject({ userId: m.ownerUserId, merchantName: 'Settle & Co', amountMinor: '5000' });
    const [row] = await db.db.select().from(withdrawalsTable).where(eq(withdrawalsTable.id, w.id));
    expect(row.customerSide).toBe('done');

    const [env] = await envelopes(Topics.merchant.withdrawalCompleted, 'withdrawalId', w.id);
    expect(validateEvent(Topics.merchant.withdrawalCompleted, env)).toEqual({ ok: true });
    const events = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, w.id));
    expect(events.map((e) => e.type)).toEqual(['withdrawal.succeeded']);
    const audit = await db.db.select().from(auditLog).where(and(eq(auditLog.merchantId, m.id), eq(auditLog.target, w.id)));
    expect(audit.map((a) => a.action).sort()).toEqual(['withdrawal.requested', 'withdrawal.succeeded']);

    expect((await withdrawals.list(m.id, {})).data.map((x) => x.id)).toEqual([w.id]);
    expect((await settlement.balance(m.id, 'live')).balances[0]).toMatchObject({ available: '38.50', withdrawable: '38.50' });
  });

  it('refuses without step-up, beyond what is withdrawable, malformed, and before the business is live', async () => {
    const m = await settledShop();
    expect((await refusal(withdrawals.create(m, owner(m, false), { asset: 'USD', amount: '1.00' }))).code).toBe('step_up_required');
    const over = await refusal(withdrawals.create(m, owner(m), { asset: 'USD', amount: '88.51' }));
    expect([over.code, over.details]).toEqual(['insufficient_funds', [{ field: 'amount', issue: 'exceeds_withdrawable' }]]);
    expect(over.message).toMatch(/at most 88\.50 USD/);
    expect((await refusal(withdrawals.create(m, owner(m), { asset: 'USD', amount: '0' }))).details).toEqual([{ field: 'amount', issue: 'not_positive' }]);
    expect((await refusal(withdrawals.create(m, owner(m), { asset: 'USD', amount: '1.005' }))).details).toEqual([{ field: 'amount', issue: 'too_precise' }]);
    expect((await refusal(withdrawals.create(m, owner(m), { asset: 'usd$', amount: '1.00' }))).details).toEqual([{ field: 'asset', issue: 'malformed' }]);
    const notLive = await shop({ live: false });
    expect((await refusal(withdrawals.create(notLive, owner(notLive), { asset: 'USD', amount: '1.00' }))).details).toEqual([{ issue: 'live_not_enabled' }]);
    expect(await db.db.select().from(withdrawalsTable).where(eq(withdrawalsTable.merchantId, m.id))).toHaveLength(0);
  });

  it('survives an outage on either side: the ledger retried with its key, the feed told until it hears', async () => {
    const m = await settledShop();
    money.failNext.count = 1;
    const w = await withdrawals.create(m, owner(m), { asset: 'USD', amount: '20.00' });
    expect(w.status).toBe('processing');
    // In flight counts against the headroom: 68.50 left, not 88.50.
    expect((await settlement.balance(m.id, 'live')).balances[0]).toMatchObject({ withdrawing: '20.00', withdrawable: '68.50' });

    pay.down.count = 1;
    await withdrawals.reconcile(new Date(Date.now() + 60_000), { merchantIds: [m.id] });
    let [row] = await db.db.select().from(withdrawalsTable).where(eq(withdrawalsTable.id, w.id));
    expect(row).toMatchObject({ status: 'succeeded', customerSide: 'pending' });
    expect(acct(m, 'SETTLED')).toBe(68_50n);

    await withdrawals.reconcile(new Date(Date.now() + 3_600_000), { merchantIds: [m.id] });
    [row] = await db.db.select().from(withdrawalsTable).where(eq(withdrawalsTable.id, w.id));
    expect(row.customerSide).toBe('done');
    expect(pay.withdrawals.has(w.id)).toBe(true);
  });

  it('fails cleanly when the balance moved between the check and the post', async () => {
    const m = await settledShop();
    // A refund drawing on available after the check: simulated by the ledger refusing.
    money.failNext.count = 1;
    money.failNext.status = 422;
    const e = await refusal(withdrawals.create(m, owner(m), { asset: 'USD', amount: '10.00' }));
    money.failNext.status = 503;
    expect([e.code, e.details]).toEqual(['insufficient_funds', [{ issue: 'insufficient_balance' }]]);
    const [row] = await db.db.select().from(withdrawalsTable).where(eq(withdrawalsTable.merchantId, m.id));
    expect(row).toMatchObject({ status: 'failed', failureCode: 'insufficient_balance', customerSide: 'none' });
    expect(acct(m, 'SETTLED')).toBe(88_50n);
  });
});

describe('reading runs', () => {
  it('lists newest first, reads one with its lines, and exports every line with the run as its total', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet', '25.00');
    await rewind([p.id], 2);
    await run(m);
    const list = await settlement.list(m.id, 'live', {});
    expect(list.data).toHaveLength(1);
    expect(list.meta).toMatchObject({ hasMore: false });
    expect((await settlement.list(m.id, 'test', {})).data).toHaveLength(0);
    expect((await settlement.list(m.id, 'live', { status: 'pending' })).data).toHaveLength(0);

    const csv = await settlement.exportCsv(m.id, 'live', list.data[0].id);
    const lines = csv.body.trim().split('\r\n');
    expect(lines[0]).toBe('line,id,date,method,source,reference,gross,fee,reserve_held,adjustments,settled,reserve_released,recovered,net,asset');
    expect(lines[1]).toMatch(new RegExp(`^payment,${p.id},.*,wallet,api,,25\\.00,0\\.38,2\\.50,0\\.00,22\\.12,,,,USD$`));
    expect(lines.at(-1)).toMatch(/^total,.*,25\.00,0\.38,2\.50,0\.00,22\.12,0\.00,0\.00,22\.12,USD$/);

    // Someone else's run is not found, not forbidden.
    const other = await shop();
    expect((await refusal(settlement.get(other.id, 'live', list.data[0].id))).code).toBe('not_found');
    expect((await refusal(settlement.get(m.id, 'live', 'nope'))).code).toBe('not_found');
  });
});

describe('statements', () => {
  it('adds up the period: sales by method, fees and what came back, reserve, settlements, withdrawals, VAT', async () => {
    const m = await shop();
    const w = await paid(m, 'wallet');
    const c = await paid(m, 'card');
    await refunds.create(m, 'live', { paymentId: w.id, amount: '40.00' }, { kind: 'api_key', id: newId() });
    await rewind([w.id, c.id], 2);
    await run(m);
    await withdrawals.create(m, owner(m), { asset: 'USD', amount: '100.00' });
    await invoices.create(m, 'live', { kind: 'user', id: m.ownerUserId }, {
      customer: { email: 'vat@example.com' },
      items: [
        { description: 'Design', quantity: '1', unitAmount: '400.00', taxRate: '16' },
        { description: 'Hosting', quantity: '1', unitAmount: '100.00', taxRate: '0' },
      ],
      send: true,
    });

    const st = await statements.statement(m, 'live', {});
    expect(st.business).toMatchObject({ name: 'Settle & Co', vatNumber: 'NTN 1234567-8', country: 'PK' });
    expect(st.currencies).toHaveLength(1);
    expect(st.currencies[0]).toMatchObject({
      asset: 'USD',
      sales: {
        payments: 2,
        gross: '200.00',
        byMethod: [
          { method: 'wallet', rate: '1.5%', payments: 1, gross: '100.00', fees: '1.50' },
          { method: 'card', rate: '2.9% + 0.30', payments: 1, gross: '100.00', fees: '3.20' },
        ],
      },
      refunds: { count: 1, amount: '40.00', feesReturned: '0.60' },
      fees: { charged: '4.70', returned: '0.60', net: '4.10' },
      reserve: { held: '20.00', released: '0.00' },
      settlements: { runs: 1, settled: '139.90', recovered: '0.00', net: '139.90' },
      withdrawals: { count: 1, amount: '100.00' },
      vat: {
        invoiced: {
          invoices: 1,
          byRate: [
            { rate: '0%', taxable: '100.00', tax: '0.00' },
            { rate: '16%', taxable: '400.00', tax: '64.00' },
          ],
          taxable: '500.00',
          tax: '64.00',
        },
        otherSales: { payments: 2, gross: '200.00' },
        platformFees: { net: '4.10', taxItemised: '0.00' },
      },
    });

    const csv = await statements.csv(m, 'live', {});
    expect(csv.body).toContain('fees,net,USD,,4.10');
    expect(csv.body).toContain('vat,invoiced_tax_16%,USD,,64.00');
    const pdf = await statements.pdf(m, 'live', {});
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.filename).toMatch(/^statement-\d{4}-\d{2}-01-to-\d{4}-\d{2}-\d{2}\.pdf$/);

    // Test mode is its own book, and a period with nothing in it says so.
    expect((await statements.statement(m, 'test', {})).currencies).toEqual([]);
    expect((await statements.statement(m, 'live', { from: '2020-01-01', to: '2020-01-31' })).currencies).toEqual([]);
  });

  it('refuses a period it cannot read', async () => {
    const m = await shop();
    const bad = async (q: Record<string, string>) => (await refusal(statements.statement(m, 'live', q))).details;
    expect(await bad({ from: '2026-13-01' })).toEqual([{ field: 'from', issue: 'malformed' }]);
    expect(await bad({ from: '2026-02-30' })).toEqual([{ field: 'from', issue: 'malformed' }]);
    expect(await bad({ from: '2026-10-10', to: '2026-10-01' })).toEqual([{ field: 'to', issue: 'before_from' }]);
    expect(await bad({ from: '2024-01-01', to: '2026-01-01' })).toEqual([{ field: 'to', issue: 'too_long' }]);
  });
});

/** The stored run in the view's words, for runs read straight from the table. */
function settlementView(s: typeof settlements.$inferSelect) {
  const m = (v: string) => (Number(v) / 100).toFixed(2);
  return {
    paymentCount: s.paymentCount,
    releaseCount: s.releaseCount,
    gross: m(s.grossMinor),
    fees: m(s.feesMinor),
    reserveHeld: m(s.reserveHeldMinor),
    adjustments: m(s.adjustmentsMinor),
    settled: m(s.settledMinor),
    recovered: {
      total: m(String(BigInt(s.recoveredLossesMinor) + BigInt(s.recoveredFeesMinor))),
      disputeLosses: m(s.recoveredLossesMinor),
      disputeFees: m(s.recoveredFeesMinor),
    },
    reserveReleased: m(s.reserveReleasedMinor),
    net: m(s.netMinor),
  };
}
