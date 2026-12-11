import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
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
import {
  checkoutSessions,
  customers,
  merchantEvents,
  merchants,
  orders,
  outbox,
  paymentMandates,
  payments,
} from '../../db/schema.js';
import { CheckoutSettingsService } from '../settings.service.js';
import { CheckoutSessionsService } from '../sessions.service.js';
import { CustomersService } from '../customers.service.js';
import { SandboxClock } from '../sandbox-clock.js';
import { AcquiringService } from '../acquiring.service.js';
import { RefundsService } from '../refunds.service.js';
import { CheckoutPageService } from '../checkout-page.service.js';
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
 * The acquiring engine end to end (P6.3): a checkout paid by wallet (S21) and
 * by card with and without 3-D Secure (S22), a saved method charged later, the
 * test mode that moves nothing, and the reconciliation that finishes whatever a
 * timeout left uncertain — against real Postgres and HTTP stand-ins for the
 * ledger, payments and the card network.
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
let page: CheckoutPageService;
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
  const refunds = new RefundsService(db, moneyClient, new PaymentsClient(), new CardClient(), metrics);
  page = new CheckoutPageService(db, moneyClient, sessions, settings);
  job = new AcquiringJob(db, acquiring, refunds, sessions, new ApiIdempotencyService(db));
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close()]);
  await closeMerchantDb();
});

async function shop(opts: { live?: boolean; name?: string } = {}) {
  const owner = newId();
  const created = await merchantsSvc.create(owner, { displayName: opts.name ?? 'Chai & Co', country: 'PK' });
  if (opts.live !== false) {
    await db.db
      .update(merchants)
      .set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date(), mcc: '5812' })
      .where(eq(merchants.id, created.id));
  }
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
}

async function session(m: Awaited<ReturnType<typeof shop>>, mode: 'test' | 'live' = 'live', over: Record<string, unknown> = {}) {
  return sessions.create(m, mode, { amount: '100.00', asset: 'USD', successUrl: 'https://shop.example/thanks', ...over }, {
    source: 'api',
    createdBy: { kind: 'api_key', id: newId() },
  });
}

function customer(funds = 1_000_00n) {
  const userId = newId();
  fund(money, userId, 'USD', funds);
  return { userId, tier: 'tier1', stepUp: false };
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

const pendingOf = (m: string) => coa.merchant(m, 'USD', 'PENDING_SETTLEMENT').code;
const reserveOf = (m: string) => coa.merchant(m, 'USD', 'RESERVE').code;
const feesUsd = coa.fees('MERCHANT', 'USD').code;

describe('checkout sessions', () => {
  it('are priced by the merchant, with a hosted-page url', async () => {
    const m = await shop();
    const s = await session(m, 'live', {
      amount: undefined,
      lineItems: [
        { name: 'Masala chai', quantity: 2, unitAmount: '3.50' },
        { name: 'Samosa', quantity: 1, unitAmount: '2.00' },
      ],
    });
    expect(s).toMatchObject({ status: 'open', amount: '9.00', asset: 'USD', mode: 'live', source: 'api' });
    expect(s.url).toMatch(new RegExp(`/checkout/${s.id}$`));
    expect(s.lineItems[0]).toMatchObject({ name: 'Masala chai', quantity: 2, unitAmount: '3.50', amount: '7.00' });
  });

  it.each([
    [{ amount: '0.49' }, 'below_minimum'],
    [{ amount: '10.005' }, 'too_precise'],
    [{ amount: 'ten' }, 'malformed'],
    [{ amount: '5.00', lineItems: [{ name: 'x', quantity: 1, unitAmount: '4.00' }] }, 'mismatch'],
    [{ asset: 'BTC' }, 'unsupported'],
    [{ successUrl: 'http://shop.example/thanks' }, 'insecure_url'],
    [{ metadata: { 'bad key!': 'x' } }, 'malformed'],
    [{ expiresInMinutes: 2 }, 'out_of_range'],
  ])('refuse %o with a reason (%s)', async (over, issue) => {
    const m = await shop();
    const e = await refusal(session(m, 'live', over));
    expect(e.details?.[0]?.issue).toBe(issue);
  });

  it('allow http://localhost in test mode only, for a developer’s machine', async () => {
    const m = await shop();
    const s = await session(m, 'test', { successUrl: 'http://localhost:4000/thanks' });
    expect(s.successUrl).toBe('http://localhost:4000/thanks');
    expect((await refusal(session(m, 'live', { successUrl: 'http://localhost:4000/thanks' }))).details?.[0]?.issue).toBe('insecure_url');
  });

  it('are live only once the business is verified; test mode works at once', async () => {
    const m = await shop({ live: false });
    expect((await refusal(session(m, 'live'))).code).toBe('kyb_required');
    expect((await session(m, 'test')).mode).toBe('test');
  });

  it('show the customer what they pay and to whom — and nothing of the merchant’s own bookkeeping', async () => {
    const m = await shop();
    const s = await session(m, 'live', { customerEmail: 'amna@example.com', metadata: { cart: 'c-991' } });
    const v = await page.view(s.id);
    expect(v).toMatchObject({ status: 'open', amount: '100.00', merchant: { name: 'Chai & Co', verified: true }, attempt: null });
    expect(JSON.stringify(v)).not.toContain('amna@example.com');
    expect(JSON.stringify(v)).not.toContain('c-991');
    expect(v.successUrl).toBeNull();
  });

  it('expire on read once their time is up, and by the job', async () => {
    const m = await shop();
    const a = await session(m);
    const b = await session(m);
    await db.db.update(checkoutSessions).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(checkoutSessions.id, a.id));
    expect((await page.view(a.id)).status).toBe('expired');
    await db.db.update(checkoutSessions).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(checkoutSessions.id, b.id));
    await job.runOnce();
    const [row] = await db.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, b.id));
    expect(row.status).toBe('expired');
    const events = await db.db.select().from(merchantEvents).where(and(eq(merchantEvents.objectId, b.id), eq(merchantEvents.type, 'checkout.session.expired')));
    expect(events).toHaveLength(1);
  });
});

describe('paying by FinFusion wallet (S21)', () => {
  it('posts the worked 100.00 payment to the cent, completes everything, and tells everyone', async () => {
    const m = await shop();
    const s = await session(m, 'live', { orderReference: 'ORD-1001' });
    const c = customer();
    const out = await acquiring.pay(s.id, c, { method: 'wallet' });
    expect(out.payment.status).toBe('succeeded');
    expect(out.session.status).toBe('completed');
    expect(out.session.successUrl).toBe(`https://shop.example/thanks?session_id=${s.id}`);

    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    expect(p).toMatchObject({
      status: 'succeeded',
      method: 'wallet',
      feeMinor: '150',
      reserveMinor: '1000',
      netMinor: '8850',
      pendingRemainingMinor: '8850',
      reserveRemainingMinor: '1000',
      feeRemainingMinor: '150',
      customerSide: 'done',
    });
    expect(p.settleAfter!.getTime()).toBeGreaterThan(p.succeededAt!.getTime());
    expect(p.reserveReleaseAfter!.getTime()).toBeGreaterThan(p.settleAfter!.getTime());

    // The ledger saw S21 exactly.
    expect(balanceOf(money, pendingOf(m.id))).toBe(8_850n);
    expect(balanceOf(money, reserveOf(m.id))).toBeGreaterThanOrEqual(1_000n);
    expect(balanceOf(money, coa.user(c.userId, 'USD', 'AVAILABLE').code)).toBe(900_00n);
    const s21 = money.received.find((r) => r.idempotencyKey === `merchant-pay:${p.id}`)!;
    expect(s21.type).toBe('merchant_payment_wallet');
    expect(s21.postings.find((x) => x.account === feesUsd)).toMatchObject({ direction: 'CR', amountMinor: '150' });

    // Payments recorded it against the customer's limits, then completed it.
    expect(pay.payments.get(p.id)).toMatchObject({ status: 'completed', entryId: p.entryId });

    // The order, the customer, the events.
    const [o] = await db.db.select().from(orders).where(eq(orders.paymentId, p.id));
    expect(o).toMatchObject({ reference: 'ORD-1001', amountMinor: '10000', fulfillmentStatus: 'unfulfilled' });
    const [cust] = await db.db.select().from(customers).where(eq(customers.id, p.customerId!));
    expect(cust.userId).toBe(c.userId);
    const types = (await db.db.select().from(merchantEvents).where(eq(merchantEvents.merchantId, m.id))).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['customer.created', 'payment.succeeded', 'checkout.session.completed']));

    // And the bus, checked against the published contract.
    const [ev] = await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.paymentSucceeded));
    const mine = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.paymentSucceeded)))
      .map((r) => r.payload as EventEnvelope)
      .find((e) => e.aggregateId === p.id)!;
    expect(ev).toBeDefined();
    expect(validateEvent(Topics.merchant.paymentSucceeded, mine).ok).toBe(true);
    expect(mine.payload).toMatchObject({ amount: '100.00', fee: '1.50', reserve: '10.00', net: '88.50', method: 'wallet', orderReference: 'ORD-1001' });
  });

  it('keeps the checkout open with the reason when payments asks for a step-up', async () => {
    const m = await shop();
    const s = await session(m);
    const c = customer();
    pay.refuse.set(c.userId, { status: 403, code: 'step_up_required', message: 'Payments of $500 or more need re-authentication.', issue: 'large_amount' });
    const e = await refusal(acquiring.pay(s.id, c, { method: 'wallet' }));
    expect(e.code).toBe('step_up_required');
    expect(e.details?.[0]?.issue).toBe('large_amount');
    const v = await page.view(s.id);
    expect(v).toMatchObject({ status: 'open', lastError: { code: 'large_amount' }, attempt: { status: 'failed' } });
    // Nothing reached the ledger.
    expect(money.received.some((r) => r.idempotencyKey === `merchant-pay:${v.attempt!.id}`)).toBe(false);

    // Stepped up, the next attempt goes through.
    pay.refuse.delete(c.userId);
    const ok = await acquiring.pay(s.id, { ...c, stepUp: true }, { method: 'wallet' });
    expect(ok.payment.status).toBe('succeeded');
  });

  it('refuses a wallet short of money, and releases it from the customer’s limits', async () => {
    const m = await shop();
    const s = await session(m);
    const c = customer(10_00n);
    const e = await refusal(acquiring.pay(s.id, c, { method: 'wallet' }));
    expect(e.code).toBe('insufficient_funds');
    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    expect(p).toMatchObject({ status: 'failed', failureCode: 'insufficient_funds', customerSide: 'done' });
    expect(pay.payments.get(p.id)?.status).toBe('failed');
  });

  it('lets exactly one of two simultaneous payments proceed', async () => {
    const m = await shop();
    const s = await session(m);
    const c = customer();
    const results = await Promise.allSettled([acquiring.pay(s.id, c, { method: 'wallet' }), acquiring.pay(s.id, c, { method: 'wallet' })]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0].reason as DomainError).code).toBe('conflict');
    expect(balanceOf(money, coa.user(c.userId, 'USD', 'AVAILABLE').code)).toBe(900_00n);
  });

  it('refuses a paid, expired or test checkout by name', async () => {
    const m = await shop();
    const s = await session(m);
    const c = customer();
    await acquiring.pay(s.id, c, { method: 'wallet' });
    expect((await refusal(acquiring.pay(s.id, c, { method: 'wallet' }))).details?.[0]?.issue).toBe('session_completed');
    const t = await session(m, 'test');
    expect((await refusal(acquiring.pay(t.id, c, { method: 'wallet' }))).details?.[0]?.issue).toBe('test_session');
    const only = await session(m, 'live', { allowedMethods: ['card'] });
    expect((await refusal(acquiring.pay(only.id, c, { method: 'wallet' }))).details?.[0]?.issue).toBe('method_not_allowed');
  });

  it('finishes a payment whose ledger reply was lost — once, with the same key', async () => {
    const m = await shop();
    const s = await session(m);
    const c = customer();
    // Mutated, not replaced: the fake ledger holds this object.
    Object.assign(money.failNext, { count: 1, status: 503, lostReply: true });
    const out = await acquiring.pay(s.id, c, { method: 'wallet' });
    expect(out.payment.status).toBe('processing');
    expect(out.session.status).toBe('processing');

    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    await db.db.update(payments).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(payments.id, p.id));
    await job.runOnce();
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after.status).toBe('succeeded');
    // Posted once: the retry was a replay of the same key, not a second debit.
    expect(balanceOf(money, coa.user(c.userId, 'USD', 'AVAILABLE').code)).toBe(900_00n);
    expect((await page.view(s.id)).status).toBe('completed');
  });
});

describe('paying by FinFusion card (S22)', () => {
  it('authorizes, captures, then posts S22 — the network position nets to zero on-us', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '20.00' });
    const c = customer();
    const cardHolder = card.add(c.userId);
    const out = await acquiring.pay(s.id, c, { method: 'card', cardId: cardHolder.cardId });
    expect(out.payment).toMatchObject({ status: 'succeeded', card: { last4: cardHolder.last4 } });
    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    // 20.00 × 2.9% = 0.58, + 0.30 = 0.88 fee; 2.00 reserve; 17.12 pending.
    expect(p).toMatchObject({ feeMinor: '88', reserveMinor: '200', netMinor: '1712', threeDs: false });
    expect(card.registered.get(m.id)).toMatchObject({ name: 'Chai & Co', mcc: '5812', country: 'PK' });
    const s22 = money.received.find((r) => r.idempotencyKey === `merchant-pay:${p.id}`)!;
    expect(s22.type).toBe('merchant_payment_card');
    expect(s22.postings.find((x) => x.account === coa.settlement('CARD', 'USD').code)).toMatchObject({ direction: 'DR', amountMinor: '2000' });
    // No wallet, no payments-side record.
    expect(pay.payments.has(p.id)).toBe(false);
  });

  it('waits on 3-D Secure, then finishes when the cardholder approves', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '80.00' });
    const c = customer();
    const holder = card.add(c.userId);
    const out = await acquiring.pay(s.id, c, { method: 'card', cardId: holder.cardId });
    expect(out.payment.status).toBe('requires_action');
    expect(out.nextAction).toMatchObject({ type: 'three_ds', demoCode: '123456' });
    expect((await page.view(s.id)).nextAction).toMatchObject({ type: 'three_ds', challengeId: out.nextAction!.challengeId });

    // Asked before answering: still waiting.
    expect((await acquiring.confirm(s.id, c.userId)).payment.status).toBe('requires_action');
    // Someone else cannot confirm it.
    expect((await refusal(acquiring.confirm(s.id, newId()))).code).toBe('not_found');

    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    card.approve(p.cardAuthorizationId!);
    const done = await acquiring.confirm(s.id, c.userId);
    expect(done.payment.status).toBe('succeeded');
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after.threeDs).toBe(true);
  });

  it('fails and reopens the checkout when the cardholder denies 3-D Secure — found by the job', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '80.00' });
    const c = customer();
    const holder = card.add(c.userId);
    await acquiring.pay(s.id, c, { method: 'card', cardId: holder.cardId });
    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    card.decline(p.cardAuthorizationId!);
    await db.db.update(payments).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(payments.id, p.id));
    await job.runOnce();
    const v = await page.view(s.id);
    expect(v).toMatchObject({ status: 'open', attempt: { status: 'failed', failure: { code: 'cardholder_declined' } } });
  });

  it('passes a card’s refusal through with its issue: frozen, or short of money', async () => {
    const m = await shop();
    const c = customer();
    const frozen = card.add(c.userId, 1_000_00n, true);
    const poor = card.add(c.userId, 1_00n);
    const e1 = await refusal(acquiring.pay((await session(m, 'live', { amount: '5.00' })).id, c, { method: 'card', cardId: frozen.cardId }));
    expect(e1).toMatchObject({ code: 'forbidden', details: [{ issue: 'card_frozen' }] });
    const e2 = await refusal(acquiring.pay((await session(m, 'live', { amount: '5.00' })).id, c, { method: 'card', cardId: poor.cardId }));
    expect(e2).toMatchObject({ code: 'declined', details: [{ issue: 'insufficient_funds' }] });
  });

  it('retries a capture that timed out, and never captures twice', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '10.00' });
    const c = customer();
    const holder = card.add(c.userId);
    card.down.set('capture', 1);
    const out = await acquiring.pay(s.id, c, { method: 'card', cardId: holder.cardId });
    expect(out.payment.status).toBe('processing');
    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    await db.db.update(payments).set({ nextAttemptAt: new Date(Date.now() - 1) }).where(eq(payments.id, p.id));
    await job.runOnce();
    const [after] = await db.db.select().from(payments).where(eq(payments.id, p.id));
    expect(after.status).toBe('succeeded');
    expect([...card.auths.values()].filter((a) => a.id === p.cardAuthorizationId && a.captureId)).toHaveLength(1);
  });

  it('takes a tap only at an in-store checkout, and tells the network it was contactless', async () => {
    const m = await shop();
    const c = customer();
    const holder = card.add(c.userId);
    const online = await session(m, 'live', { amount: '5.00' });
    expect((await refusal(acquiring.pay(online.id, c, { method: 'card', cardId: holder.cardId, presentment: 'tap' }))).details?.[0]?.issue).toBe('pos_only');
    const pos = await sessions.create(m, 'live', { amount: '5.00' }, { source: 'pos', createdBy: { kind: 'user', id: m.ownerUserId }, defaultTtlMinutes: 15 });
    await acquiring.pay(pos.id, c, { method: 'card', cardId: holder.cardId, presentment: 'tap' });
    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, pos.id));
    expect(card.auths.get(p.cardAuthorizationId!)?.channel).toBe('contactless');
  });
});

describe('saved methods (mandates) and merchant-initiated charges', () => {
  it('saves a card at checkout — the token sealed — and charges it later with no 3-D Secure', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '10.00', savePaymentMethod: true });
    const c = customer();
    const holder = card.add(c.userId);
    await acquiring.pay(s.id, c, { method: 'card', cardId: holder.cardId });
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.merchantId, m.id));
    expect(mandate).toMatchObject({ method: 'card', status: 'active', cardLast4: holder.last4, userId: c.userId });
    expect(mandate.cardTokenEnc).not.toContain(holder.token);
    expect(mandate.cardTokenEnc).not.toMatch(/^tok_/);

    // 80.00 is over the 3-D Secure floor — and a merchant-initiated charge is never challenged.
    const charged = await acquiring.charge(m, 'live', { mandateId: mandate.id, amount: '80.00', description: 'Monthly box' });
    expect(charged).toMatchObject({ status: 'succeeded', initiatedBy: 'merchant', mandateId: mandate.id, amount: '80.00' });
    const [p] = await db.db.select().from(payments).where(eq(payments.id, charged.id));
    expect(card.auths.get(p.cardAuthorizationId!)).toMatchObject({ initiatedBy: 'merchant', status: 'captured' });
  });

  it('answers a declined charge with the payment, failed, rather than an error', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '10.00', savePaymentMethod: true });
    const c = customer();
    const holder = card.add(c.userId);
    await acquiring.pay(s.id, c, { method: 'card', cardId: holder.cardId });
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.merchantId, m.id));
    holder.available = 0n;
    const charged = await acquiring.charge(m, 'live', { mandateId: mandate.id, amount: '10.00' });
    expect(charged).toMatchObject({ status: 'failed', failure: { code: 'insufficient_funds' } });
  });

  it('asks for a step-up before saving a wallet, then charges it within the customer’s limits', async () => {
    const m = await shop();
    const s = await session(m, 'live', { amount: '10.00', savePaymentMethod: true });
    const c = customer();
    expect((await refusal(acquiring.pay(s.id, c, { method: 'wallet' }))).details?.[0]?.issue).toBe('mandate_consent');
    await acquiring.pay(s.id, { ...c, stepUp: true }, { method: 'wallet' });
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.merchantId, m.id));
    expect(mandate).toMatchObject({ method: 'wallet', cardTokenEnc: null });
    const charged = await acquiring.charge(m, 'live', { mandateId: mandate.id, amount: '5.00' });
    expect(charged.status).toBe('succeeded');
    expect(pay.payments.get(charged.id)).toMatchObject({ status: 'completed' });
  });

  it('refuses a revoked mandate, and one belonging to another business', async () => {
    const m = await shop();
    const other = await shop({ name: 'Other Shop' });
    const s = await session(m, 'live', { amount: '10.00', savePaymentMethod: true });
    const c = customer();
    await acquiring.pay(s.id, c, { method: 'card', cardId: card.add(c.userId).cardId });
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.merchantId, m.id));
    expect((await refusal(acquiring.charge(other, 'live', { mandateId: mandate.id, amount: '1.00' }))).code).toBe('not_found');
    await db.db.update(paymentMandates).set({ status: 'revoked', revokedAt: new Date(), revokedBy: 'customer' }).where(eq(paymentMandates.id, mandate.id));
    expect((await refusal(acquiring.charge(m, 'live', { mandateId: mandate.id, amount: '1.00' }))).details?.[0]?.issue).toBe('mandate_revoked');
  });
});

describe('test mode (ADR-014 §7)', () => {
  it('pays with a chosen outcome and moves nothing', async () => {
    const m = await shop({ live: false });
    const s = await session(m, 'test', { amount: '12.00' });
    const posted = money.received.length;
    const out = await acquiring.testPay(s.id, { method: 'card', outcome: 'succeed', email: 'dev@shop.example' });
    expect(out.payment).toMatchObject({ status: 'succeeded', card: { last4: '4242' } });
    expect(money.received.length).toBe(posted);
    const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
    expect(p).toMatchObject({ mode: 'test', entryId: null, feeMinor: '65', userId: null });
    const events = await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.paymentSucceeded));
    expect(events.some((e) => (e.payload as EventEnvelope).aggregateId === p.id)).toBe(false);
    // The test customer is found by email the next time.
    const again = await session(m, 'test', { amount: '1.00' });
    await acquiring.testPay(again.id, { method: 'wallet', outcome: 'succeed', email: 'DEV@shop.example' });
    const [p2] = await db.db.select().from(payments).where(eq(payments.sessionId, again.id));
    expect(p2.customerId).toBe(p.customerId);
  });

  it('declines, and walks a 3-D Secure challenge with the fixed test code', async () => {
    const m = await shop({ live: false });
    const s = await session(m, 'test', { amount: '12.00' });
    expect((await refusal(acquiring.testPay(s.id, { method: 'card', outcome: 'decline' }))).details?.[0]?.issue).toBe('card_declined');
    const challenged = await acquiring.testPay(s.id, { method: 'card', outcome: 'three_ds' });
    expect(challenged.nextAction).toMatchObject({ type: 'three_ds', demoCode: '424242', test: true });
    expect((await refusal(acquiring.testConfirm(s.id, { code: '000000' }))).details?.[0]?.issue).toBe('wrong_code');
    expect((await acquiring.testConfirm(s.id, { code: '424242' })).payment.status).toBe('succeeded');
  });

  it('is refused on a live checkout, and 3-D Secure is for cards only', async () => {
    const m = await shop();
    const live = await session(m, 'live');
    expect((await refusal(acquiring.testPay(live.id, { method: 'wallet', outcome: 'succeed' }))).details?.[0]?.issue).toBe('live_session');
    const t = await session(m, 'test');
    expect((await refusal(acquiring.testPay(t.id, { method: 'wallet', outcome: 'three_ds' }))).details?.[0]?.issue).toBe('card_only');
  });

  it('charges a test mandate with a test outcome, and refuses testOutcome in live', async () => {
    const m = await shop();
    const t = await session(m, 'test', { amount: '3.00', savePaymentMethod: true });
    await acquiring.testPay(t.id, { method: 'card', outcome: 'succeed', email: 'sub@shop.example' });
    const [mandate] = await db.db.select().from(paymentMandates).where(and(eq(paymentMandates.merchantId, m.id), eq(paymentMandates.mode, 'test')));
    expect(mandate).toMatchObject({ method: 'card', cardTokenEnc: null, cardLast4: '4242' });
    expect((await acquiring.charge(m, 'test', { mandateId: mandate.id, amount: '3.00' })).status).toBe('succeeded');
    expect((await acquiring.charge(m, 'test', { mandateId: mandate.id, amount: '3.00', testOutcome: 'decline' })).status).toBe('failed');
    expect((await refusal(acquiring.charge(m, 'live', { mandateId: randomUUID(), amount: '1.00' }))).code).toBe('not_found');
  });
});
