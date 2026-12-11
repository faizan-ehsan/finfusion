import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics, validateEvent, type EventEnvelope } from '@finfusion/events';
import { coa } from '@finfusion/ledger-kit';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import { merchantEvents, merchants, outbox, payments, refunds as refundsTable } from '../../db/schema.js';
import { CheckoutSettingsService } from '../settings.service.js';
import { CheckoutSessionsService } from '../sessions.service.js';
import { CustomersService } from '../customers.service.js';
import { SandboxClock } from '../sandbox-clock.js';
import { AcquiringService } from '../acquiring.service.js';
import { RefundsService } from '../refunds.service.js';
import { OrdersService } from '../orders.service.js';
import { PaymentQueriesService } from '../payment-queries.service.js';
import { ApiIdempotencyService } from '../idempotency.service.js';
import { AcquiringJob } from '../../jobs/acquiring.job.js';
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
 * Refunds (S25, S25r) and orders, end to end: the draw order of ADR-014 §2 on
 * the ledger, the lock that stops two refunds over-drawing one payment, the
 * refusal that says how much the merchant is short, and the card leg that is
 * undone when the network will not take it.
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
let orders: OrdersService;
let queries: PaymentQueriesService;
let job: AcquiringJob;

beforeAll(async () => {
  [money, kyc, profile, pay, card] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile(), startFakePayments(), startFakeCard()]);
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
  const clock = new SandboxClock();
  merchantsSvc = new MerchantsService(db, new MerchantAccess(db), moneyClient, new KycClient());
  sessions = new CheckoutSessionsService(db, moneyClient, settings, metrics);
  acquiring = new AcquiringService(db, moneyClient, new PaymentsClient(), new CardClient(), customersSvc, sessions, clock, metrics);
  refunds = new RefundsService(db, moneyClient, new PaymentsClient(), new CardClient(), metrics);
  orders = new OrdersService(db, moneyClient, refunds);
  queries = new PaymentQueriesService(db, moneyClient, refunds, clock);
  job = new AcquiringJob(db, acquiring, refunds, sessions, new ApiIdempotencyService(db));
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close()]);
  await closeMerchantDb();
});

async function shop() {
  const owner = newId();
  const created = await merchantsSvc.create(owner, { displayName: 'Refund Row', country: 'PK' });
  await db.db
    .update(merchants)
    .set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() })
    .where(eq(merchants.id, created.id));
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
}

/** A settled-looking live payment of `amount`, by wallet or card. */
async function paid(m: Awaited<ReturnType<typeof shop>>, method: 'wallet' | 'card', amount = '100.00', mode: 'live' | 'test' = 'live') {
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
  return p;
}

const api = (id = newId()) => ({ kind: 'api_key' as const, id });

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

describe('refunds (S25)', () => {
  it('reproduces the worked 40.00 refund: 0.60 fee back, 4.00 reserve, 35.40 pending', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const r = await refunds.create(m, 'live', { paymentId: p.id, amount: '40.00', reason: 'One item out of stock' }, api());
    expect(r).toMatchObject({
      status: 'succeeded',
      amount: '40.00',
      feeReturned: '0.60',
      drawnFrom: { reserve: '4.00', pending: '35.40', settled: '0.00' },
      reason: 'One item out of stock',
    });
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after).toMatchObject({ refundedMinor: '4000', feeRemainingMinor: '90', reserveRemainingMinor: '600', pendingRemainingMinor: '5310' });
    // The ledger agrees with the row — ADR-014 §5's invariant.
    expect(balanceOf(money, coa.merchant(m.id, 'USD', 'PENDING_SETTLEMENT').code)).toBe(5_310n);
    expect(balanceOf(money, coa.merchant(m.id, 'USD', 'RESERVE').code)).toBe(600n);
    // The customer got it back, and their feed was told.
    expect(balanceOf(money, coa.user(p.userId!, 'USD', 'AVAILABLE').code)).toBe(940_00n);
    const [refundRow] = await db.db.select().from(refundsTable).where(eq(refundsTable.paymentId, p.id));
    expect(pay.refunds.get(refundRow.id)).toMatchObject({ paymentId: p.id, amountMinor: '4000' });
    // An event on the bus, against its contract.
    const ev = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.paymentRefunded)))
      .map((o) => o.payload as EventEnvelope)
      .find((e) => e.aggregateId === refundRow.id)!;
    expect(validateEvent(Topics.merchant.paymentRefunded, ev).ok).toBe(true);
    expect(ev.payload).toMatchObject({ amount: '40.00', feeReturned: '0.60', full: false });
  });

  it('returns the rest of the fee with the final refund, leaving the payment’s buckets empty', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await refunds.create(m, 'live', { paymentId: p.id, amount: '40.00' }, api());
    const last = await refunds.create(m, 'live', { paymentId: p.id }, api());
    expect(last).toMatchObject({ amount: '60.00', feeReturned: '0.90' });
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after).toMatchObject({ refundedMinor: '10000', feeRemainingMinor: '0', reserveRemainingMinor: '0', pendingRemainingMinor: '0' });
    expect((await refusal(refunds.create(m, 'live', { paymentId: p.id, amount: '0.01' }, api()))).details?.[0]?.issue).toBe('fully_refunded');
    const detail = await queries.detail(m.id, 'live', p.id);
    expect(detail).toMatchObject({ refundStatus: 'full', refundable: '0.00' });
    expect(detail.refunds).toHaveLength(2);
  });

  it('never lets two refunds at once draw more than the payment', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const results = await Promise.allSettled([
      refunds.create(m, 'live', { paymentId: p.id, amount: '70.00' }, api()),
      refunds.create(m, 'live', { paymentId: p.id, amount: '70.00' }, api()),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after.refundedMinor).toBe('7000');
  });

  it('refuses more than is refundable, a failed payment, and a stranger’s payment', async () => {
    const m = await shop();
    const other = await shop();
    const p = await paid(m, 'wallet', '10.00');
    expect((await refusal(refunds.create(m, 'live', { paymentId: p.id, amount: '10.01' }, api()))).details?.[0]?.issue).toBe('exceeds_refundable');
    expect((await refusal(refunds.create(other, 'live', { paymentId: p.id }, api()))).code).toBe('not_found');
    expect((await refusal(refunds.create(m, 'test', { paymentId: p.id }, api()))).code).toBe('not_found');
  });

  it('needs a step-up for a live refund from the portal, not for a server key', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet', '10.00');
    const e = await refusal(refunds.create(m, 'live', { paymentId: p.id, amount: '1.00' }, { kind: 'user', id: m.ownerUserId }));
    expect(e.code).toBe('step_up_required');
    const ok = await refunds.create(m, 'live', { paymentId: p.id, amount: '1.00' }, { kind: 'user', id: m.ownerUserId, stepUp: true });
    expect(ok.status).toBe('succeeded');
  });

  it('says how much the merchant is short when the draw reaches an empty balance, and undoes the reservation', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    // T+2 has run for this payment: its pending moved to SETTLED — and the
    // merchant has since withdrawn it all.
    await db.db.update(payments).set({ pendingRemainingMinor: '0', settledAt: new Date() }).where(eq(payments.id, p.id));
    money.balances.set(coa.merchant(m.id, 'USD', 'PENDING_SETTLEMENT').code, 0n);
    money.balances.set(coa.merchant(m.id, 'USD', 'SETTLED').code, 10_00n);
    const e = await refusal(refunds.create(m, 'live', { paymentId: p.id, amount: '40.00' }, api()));
    expect(e.code).toBe('insufficient_funds');
    // 40.00 − 0.60 fee − 4.00 reserve = 35.40 from SETTLED; 10.00 there: 25.40 short.
    expect(e.message).toMatch(/25\.40 USD short/);
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after).toMatchObject({ refundedMinor: '0', feeRemainingMinor: '150', reserveRemainingMinor: '1000' });
    const [failed] = await db.db.select().from(refundsTable).where(eq(refundsTable.paymentId, p.id));
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'insufficient_balance', entryId: null });
  });

  it('moves nothing in test mode', async () => {
    const m = await shop();
    const p = await paid(m, 'card', '12.00', 'test');
    const before = money.received.length;
    const r = await refunds.create(m, 'test', { paymentId: p.id }, api());
    expect(r).toMatchObject({ status: 'succeeded', amount: '12.00', feeReturned: '0.65' });
    expect(money.received.length).toBe(before);
  });
});

describe('card refunds: two legs', () => {
  it('credits the network with S25, then returns the money through the card service', async () => {
    const m = await shop();
    const p = await paid(m, 'card', '20.00');
    const r = await refunds.create(m, 'live', { paymentId: p.id, amount: '5.00' }, api());
    expect(r.status).toBe('succeeded');
    const [row] = await db.db.select().from(refundsTable).where(eq(refundsTable.id, r.id));
    expect(row.cardRefundId).not.toBeNull();
    const s25 = money.received.find((x) => x.idempotencyKey === `merchant-refund:${r.id}`)!;
    expect(s25.postings.find((x) => x.account === coa.settlement('CARD', 'USD').code)).toMatchObject({ direction: 'CR', amountMinor: '500' });
    const auth = card.auths.get(p.cardAuthorizationId!)!;
    expect(auth.refunded).toBe(500n);
  });

  it('undoes S25 with S25r when the network refuses the refund for good', async () => {
    const m = await shop();
    const p = await paid(m, 'card', '20.00');
    card.refuseRefunds.issue = 'chargeback_exceeds_capture';
    try {
      const e = await refusal(refunds.create(m, 'live', { paymentId: p.id, amount: '5.00' }, api()));
      expect(e.details?.[0]?.issue).toBe('card_refund_refused');
    } finally {
      card.refuseRefunds.issue = null;
    }
    const [row] = await db.db.select().from(refundsTable).where(eq(refundsTable.paymentId, p.id));
    expect(row).toMatchObject({ status: 'failed', failureCode: 'card_refund_refused' });
    const reversal = money.received.find((x) => x.idempotencyKey === `merchant-refund-reversal:${row.id}`)!;
    expect(reversal.type).toBe('merchant_refund_reversal');
    // Buckets and ledger back where they were.
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after).toMatchObject({ refundedMinor: '0', feeRemainingMinor: after.feeMinor, pendingRemainingMinor: after.netMinor });
    expect(balanceOf(money, coa.merchant(m.id, 'USD', 'PENDING_SETTLEMENT').code)).toBe(BigInt(after.netMinor));
  });

  it('retries a card leg that timed out, with the same key, until it lands', async () => {
    const m = await shop();
    const p = await paid(m, 'card', '20.00');
    card.down.set('refund', 1);
    const r = await refunds.create(m, 'live', { paymentId: p.id, amount: '5.00' }, api());
    expect(r.status).toBe('processing');
    await db.db.update(refundsTable).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(refundsTable.id, r.id));
    await job.runOnce();
    const [row] = await db.db.select().from(refundsTable).where(eq(refundsTable.id, r.id));
    expect(row.status).toBe('succeeded');
    expect(card.auths.get(p.cardAuthorizationId!)!.refunded).toBe(500n);
  });
});

describe('orders', () => {
  it('tell the whole story of a sale, and track fulfilment with an audit trail', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet', '30.00');
    await refunds.create(m, 'live', { paymentId: p.id, amount: '5.00' }, api());
    const list = await orders.list(m.id, 'live', {});
    expect(list.data).toHaveLength(1);
    const order = await orders.get(m.id, 'live', list.data[0].id);
    expect(order).toMatchObject({ amount: '30.00', fulfillmentStatus: 'unfulfilled', payment: { id: p.id, refunded: '5.00' } });
    expect(order.refunds).toHaveLength(1);
    expect(order.customer).not.toBeNull();

    const fulfilled = await orders.setFulfillment(m.id, 'live', order.id, 'fulfilled', { kind: 'user', id: m.ownerUserId });
    expect(fulfilled.fulfillmentStatus).toBe('fulfilled');
    expect(fulfilled.fulfilledAt).not.toBeNull();
    const noted = await orders.addNote(m.id, 'live', order.id, 'Shipped with TCS, tracking 12345', { kind: 'user', id: m.ownerUserId });
    expect(noted.notes).toEqual([expect.objectContaining({ text: 'Shipped with TCS, tracking 12345', byUserId: m.ownerUserId })]);
    const events = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, order.id));
    expect(events.map((e) => e.type)).toContain('order.fulfilled');

    expect((await refusal(orders.setFulfillment(m.id, 'live', order.id, 'shipped', { kind: 'user', id: m.ownerUserId }))).code).toBe('validation_error');
    expect((await refusal(orders.addNote(m.id, 'live', order.id, '   ', { kind: 'user', id: m.ownerUserId }))).code).toBe('validation_error');
    const stranger = await shop();
    expect((await refusal(orders.get(stranger.id, 'live', order.id))).code).toBe('not_found');
  });

  it('page newest first with a cursor that does not skip or repeat', async () => {
    const m = await shop();
    for (let i = 0; i < 5; i++) await paid(m, 'wallet', '1.00', 'test');
    const first = await orders.list(m.id, 'test', { limit: '2' });
    const second = await orders.list(m.id, 'test', { limit: '2', cursor: first.meta.nextCursor! });
    const third = await orders.list(m.id, 'test', { limit: '2', cursor: second.meta.nextCursor! });
    const ids = [...first.data, ...second.data, ...third.data].map((o) => o.id);
    expect(new Set(ids).size).toBe(5);
    expect(third.meta.hasMore).toBe(false);
    const paymentsPage = await queries.list(m.id, 'test', { limit: '10', status: 'succeeded' });
    expect(paymentsPage.data).toHaveLength(5);
  });
});
