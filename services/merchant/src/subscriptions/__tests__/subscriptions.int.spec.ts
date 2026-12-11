import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq, sql } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import {
  checkoutSessions,
  merchantEvents,
  merchants,
  outbox,
  paymentMandates,
  payments,
  subscriptionCycles,
  subscriptions,
} from '../../db/schema.js';
import { CheckoutSettingsService } from '../../acquiring/settings.service.js';
import { CheckoutSessionsService } from '../../acquiring/sessions.service.js';
import { CustomersService } from '../../acquiring/customers.service.js';
import { SandboxClock } from '../../acquiring/sandbox-clock.js';
import { AcquiringService } from '../../acquiring/acquiring.service.js';
import { MerchantOutboxRelay } from '../../events/outbox.relay.js';
import { SubscriptionsService } from '../subscriptions.service.js';
import { SubscriptionsJob } from '../../jobs/subscriptions.job.js';
import {
  closeMerchantDb,
  fund,
  merchantDb,
  merchantMetrics,
  newId,
  startFakeCard,
  startFakeKyc,
  startFakeMoney,
  startFakeNotify,
  startFakePayments,
  startFakeProfile,
  type FakeCard,
  type FakeKyc,
  type FakeMoney,
  type FakeNotify,
  type FakePayments,
  type FakeProfile,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

/**
 * Subscriptions against a real Postgres, through the real acquiring engine:
 * every charge here is an actual payment — test-mode outcomes for the shapes,
 * live wallet and card payments where the ledger, the customer's limits and
 * the bus matter. Time is moved per subscription (`rewind`), never globally,
 * so one test's clock cannot bill another test's subscriptions.
 */

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let pay: FakePayments;
let card: FakeCard;
let notify: FakeNotify;
let merchantsSvc: MerchantsService;
let acquiring: AcquiringService;
let subs: SubscriptionsService;
let customersSvc: CustomersService;
let sessions: CheckoutSessionsService;
let clock: SandboxClock;
let relay: MerchantOutboxRelay;
let DAY: number;

beforeAll(async () => {
  [money, kyc, profile, pay, card, notify] = await Promise.all([
    startFakeMoney(),
    startFakeKyc(),
    startFakeProfile(),
    startFakePayments(),
    startFakeCard(),
    startFakeNotify(),
  ]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.PAYMENTS_SERVICE_URL = pay.url;
  process.env.CARD_SERVICE_URL = card.url;
  process.env.NOTIFICATION_SERVICE_URL = notify.url;
  db = await merchantDb();
  const moneyClient = new MoneyClient();
  const metrics = merchantMetrics();
  clock = new SandboxClock();
  DAY = clock.dayLengthSeconds * 1000;
  const settings = new CheckoutSettingsService(db);
  customersSvc = new CustomersService(db, new ProfileClient());
  merchantsSvc = new MerchantsService(db, new MerchantAccess(db), moneyClient, new KycClient());
  sessions = new CheckoutSessionsService(db, moneyClient, settings, metrics);
  acquiring = new AcquiringService(db, moneyClient, new PaymentsClient(), new CardClient(), customersSvc, sessions, clock, metrics);
  subs = new SubscriptionsService(db, moneyClient, customersSvc, sessions, settings, clock, acquiring, new CardClient());
  relay = new MerchantOutboxRelay(db, metrics);
  // `runBilling` bills every due subscription in the suite's database, and the
  // database outlives the run: on the sandbox clock (a "month" is minutes), the
  // subscriptions every earlier run left behind fall further behind each day,
  // and one call came to spend its whole 30 s renewing them. Parked far ahead,
  // they stay as they were and this run bills only its own.
  await db.db.execute(sql`UPDATE merchant.subscriptions SET next_billing_at = now() + interval '100 years' WHERE next_billing_at IS NOT NULL`);
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close(), notify.close()]);
  await closeMerchantDb();
});

type Shop = typeof merchants.$inferSelect;

async function shop(opts: { live?: boolean; name?: string } = {}): Promise<Shop> {
  const owner = newId();
  const created = await merchantsSvc.create(owner, { displayName: opts.name ?? 'Streamly', country: 'PK' });
  if (opts.live) {
    await db.db
      .update(merchants)
      .set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() })
      .where(eq(merchants.id, created.id));
  }
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
}

const actorOf = (m: Shop) => ({ kind: 'user' as const, id: m.ownerUserId });

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

const tokenOf = (url: string) => url.split('/subscribe/')[1];

async function plan(m: Shop, mode: 'test' | 'live', over: Record<string, unknown> = {}) {
  return subs.createPlan(m, mode, actorOf(m), { name: 'Pro', amount: '10.00', asset: 'USD', interval: 'month', ...over });
}

/**
 * Moves one subscription's clock: every time it holds (and its bills') is
 * shifted `ms` into the past, as if that much time had gone by for it alone.
 */
async function rewind(id: string, ms: number) {
  const by = sql`${ms}::float8 * interval '1 millisecond'`;
  await db.db.execute(sql`
    UPDATE ${subscriptions} SET
      trial_start = trial_start - ${by}, trial_end = trial_end - ${by}, trial_notice_at = trial_notice_at - ${by},
      current_period_start = current_period_start - ${by}, current_period_end = current_period_end - ${by},
      billing_anchor = billing_anchor - ${by}, next_billing_at = next_billing_at - ${by},
      incomplete_expires_at = incomplete_expires_at - ${by}, past_due_since = past_due_since - ${by}
    WHERE id = ${id}`);
  await db.db.execute(sql`
    UPDATE ${subscriptionCycles} SET
      period_start = period_start - ${by}, period_end = period_end - ${by},
      next_retry_at = next_retry_at - ${by}, first_failed_at = first_failed_at - ${by}
    WHERE subscription_id = ${id}`);
}

async function row(id: string) {
  const [r] = await db.db.select().from(subscriptions).where(eq(subscriptions.id, id));
  return r;
}

async function cyclesOf(id: string) {
  return db.db.select().from(subscriptionCycles).where(eq(subscriptionCycles.subscriptionId, id)).orderBy(asc(subscriptionCycles.createdAt));
}

/**
 * The event types recorded for an object, **sorted**: events written in one
 * transaction share a `created_at`, so their order on read is not theirs to
 * promise — a webhook receiver orders by the object's own state, not by arrival.
 */
async function eventsFor(id: string) {
  const rows = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, id));
  return rows.map((r) => r.type).sort();
}

async function outboxFor(topic: string, subscriptionId: string) {
  return (await envelopesFor(topic, subscriptionId)).map((e) => e.payload);
}

async function envelopesFor(topic: string, subscriptionId: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic)).orderBy(asc(outbox.createdAt));
  return rows.map((r) => r.payload as { payload: Record<string, unknown> }).filter((e) => e.payload.subscriptionId === subscriptionId);
}

/** Every event this subscription put on the bus, checked against its published contract. */
async function contractsHold(subscriptionId: string) {
  for (const topic of [Topics.subscription.charged, Topics.subscription.paymentFailed, Topics.subscription.trialEnding]) {
    for (const e of await envelopesFor(topic, subscriptionId)) expect(validateEvent(topic, e)).toEqual({ ok: true });
  }
}

/** A test-mode subscription started at its hosted checkout, as a customer would. */
async function startedTest(m: Shop, over: Record<string, unknown> = {}, planOver: Record<string, unknown> = {}) {
  const p = await plan(m, 'test', planOver);
  const created = await subs.create(m, 'test', actorOf(m), { planId: p.id, customer: { email: `c${newId().slice(0, 6)}@example.com` }, ...over });
  const s = await subs.openCheckout(tokenOf(created.url));
  await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
  return { plan: p, sub: await subs.get(m.id, 'test', created.id), token: tokenOf(created.url) };
}

/** A live subscriber: a FinFusion user with a funded wallet, found by @tag. */
function subscriber(fundMinor = 0n) {
  const handle = `@u${newId().slice(0, 8)}`;
  const userId = profile.add(handle, 'Sana Malik');
  if (fundMinor > 0n) fund(money, userId, 'USD', fundMinor);
  return { handle, userId };
}

/** A live subscription on a wallet trial, past its trial (so the next pass charges it). */
async function liveTrial(m: Shop, opts: { fund?: bigint; trialDays?: number; planOver?: Record<string, unknown> } = {}) {
  const p = await plan(m, 'live', { trialDays: opts.trialDays ?? 7, ...opts.planOver });
  const u = subscriber(opts.fund ?? 0n);
  const created = await subs.create(m, 'live', actorOf(m), { planId: p.id, customer: { tag: u.handle } });
  await subs.startTrialFromPage(tokenOf(created.url), { payer: { userId: u.userId, stepUp: true } }, { method: 'wallet' });
  return { plan: p, id: created.id, token: tokenOf(created.url), ...u };
}

// =====================================================================================

describe('plans', () => {
  it('are created with a price, a period, a trial and a proration rule — and refused when they cannot be billed', async () => {
    const m = await shop();
    const p = await plan(m, 'test', { description: 'Everything', trialDays: 14, proration: 'none', interval: 'month', intervalCount: 3 });
    expect(p).toMatchObject({ object: 'plan', name: 'Pro', amount: '10.00', asset: 'USD', interval: 'month', intervalCount: 3, trialDays: 14, proration: 'none', active: true, subscribers: 0 });
    expect((await refusal(plan(m, 'test', { amount: '0.10' }))).details).toEqual([{ field: 'amount', issue: 'below_minimum' }]);
    expect((await refusal(plan(m, 'test', { interval: 'year', intervalCount: 2 }))).details).toEqual([{ field: 'intervalCount', issue: 'malformed' }]);
    expect((await refusal(plan(m, 'test', { interval: 'fortnight' }))).details).toEqual([{ field: 'interval', issue: 'malformed' }]);
    expect((await refusal(plan(m, 'test', { asset: 'BTC' }))).details).toEqual([{ field: 'asset', issue: 'unsupported' }]);
    expect((await refusal(plan(m, 'test', { name: '' }))).details).toEqual([{ field: 'name', issue: 'malformed' }]);
    expect(await eventsFor(p.id)).toEqual(['plan.created']);
  });

  it('keep their price once someone subscribes, and once archived take no one new', async () => {
    const m = await shop();
    const p = await plan(m, 'test');
    // Nobody yet: the price can still move.
    expect(await subs.updatePlan(m, 'test', p.id, { amount: '12.00' })).toMatchObject({ amount: '12.00' });
    await subs.create(m, 'test', actorOf(m), { planId: p.id, customer: { email: 'first@example.com' } });
    expect((await refusal(subs.updatePlan(m, 'test', p.id, { amount: '15.00' }))).details).toEqual([{ issue: 'plan_in_use' }]);
    // Everything else stays editable.
    expect(await subs.updatePlan(m, 'test', p.id, { name: 'Pro (2026)', trialDays: 7 })).toMatchObject({ name: 'Pro (2026)', trialDays: 7, amount: '12.00' });
    expect(await subs.updatePlan(m, 'test', p.id, { active: false })).toMatchObject({ active: false });
    expect((await refusal(subs.create(m, 'test', actorOf(m), { planId: p.id, customer: { email: 'second@example.com' } }))).details).toEqual([{ issue: 'plan_archived' }]);
    const listed = await subs.listPlans(m.id, 'test', { active: 'false' });
    expect(listed.data.map((x) => x.id)).toEqual([p.id]);
    // Another business, or the other mode, cannot see it.
    expect((await refusal(subs.getPlan((await shop()).id, 'test', p.id))).code).toBe('not_found');
    expect((await refusal(subs.getPlan(m.id, 'live', p.id))).code).toBe('not_found');
  });
});

describe('starting a subscription', () => {
  it('without a trial: the customer pays the first period at the hosted checkout, and the method they paid with is kept', async () => {
    const m = await shop();
    const p = await plan(m, 'test');
    const created = await subs.create(m, 'test', actorOf(m), { planId: p.id, quantity: 2, customer: { email: 'ayesha@example.com', name: 'Ayesha' } });
    expect(created).toMatchObject({ status: 'incomplete', quantity: 2, amount: '20.00', mandateId: null, upcoming: null });
    const token = tokenOf(created.url);
    expect(await subs.publicView(token)).toMatchObject({ action: 'subscribe', amount: '20.00', customerName: 'Ayesha', subscriberLinked: false });

    const s = await subs.openCheckout(token);
    const [session] = await db.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, s.id));
    expect(session).toMatchObject({ source: 'subscription', sourceRef: created.id, savePaymentMethod: true, amountMinor: '2000', customerId: created.customerId });
    expect(session.successUrl).toContain(`/subscribe/${token}`);
    await acquiring.testPay(s.id, { method: 'card', outcome: 'succeed' });

    const after = await subs.get(m.id, 'test', created.id);
    expect(after).toMatchObject({ status: 'active', cyclesPaid: 1, paymentMethod: { method: 'card', createdVia: 'payment', card: { last4: '4242' } } });
    expect(new Date(after.currentPeriodEnd!).getTime() - new Date(after.currentPeriodStart!).getTime()).toBe(30 * DAY);
    expect(after.upcoming).toMatchObject({ amount: '20.00', at: after.currentPeriodEnd });
    expect(after.cycles).toHaveLength(1);
    expect(after.cycles[0]).toMatchObject({ kind: 'cycle', number: 1, status: 'paid', amount: '20.00', amountDue: '20.00' });
    const [paid] = await db.db.select().from(payments).where(eq(payments.id, after.cycles[0].paymentId!));
    expect(paid).toMatchObject({ source: 'subscription', subscriptionId: created.id });
    expect(await eventsFor(created.id)).toEqual(['subscription.activated', 'subscription.charged', 'subscription.created']);
    expect(after.timeline.map((t) => t.type)).toEqual(['created', 'charged', 'payment_method_updated']);
    // Nothing more to pay now.
    expect((await refusal(subs.openCheckout(token))).details).toEqual([{ issue: 'nothing_due' }]);
    expect(await subs.publicView(token)).toMatchObject({ action: null, status: 'active' });
  });

  it('with a trial: a method is kept, nothing is charged, and the trial ends with the first charge', async () => {
    const m = await shop();
    const p = await plan(m, 'test', { trialDays: 14 });
    const created = await subs.create(m, 'test', actorOf(m), { planId: p.id, customer: { email: 'trial@example.com' } });
    const token = tokenOf(created.url);
    expect(created.trialDays).toBe(14);
    expect(await subs.publicView(token)).toMatchObject({ action: 'start_trial' });
    expect((await refusal(subs.openCheckout(token))).details).toEqual([{ issue: 'trial_needs_setup' }]);
    expect((await refusal(subs.startTrialFromPage(token, { test: true, outcome: 'decline' }, { method: 'card' }))).code).toBe('declined');
    expect((await refusal(subs.startTrialFromPage(token, { payer: { userId: newId(), stepUp: true } }, { method: 'wallet' }))).details).toEqual([
      { field: 'mode', issue: 'test_session' },
    ]);

    const started = await subs.startTrialFromPage(token, { test: true }, { method: 'card' });
    expect(started).toMatchObject({ status: 'trialing', action: null, upcoming: { amount: '10.00' } });
    const t = await row(created.id);
    expect(t.trialEnd!.getTime() - t.trialStart!.getTime()).toBe(14 * DAY);
    expect(t.trialNoticeAt!.getTime()).toBe(t.trialEnd!.getTime() - 3 * DAY);
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.id, t.mandateId!));
    expect(mandate).toMatchObject({ createdVia: 'setup', createdFromPaymentId: null, method: 'card', cardLast4: '4242' });
    expect(await cyclesOf(created.id)).toEqual([]);

    // Eleven days on: notice, once.
    await rewind(created.id, 11 * DAY + 1000);
    await subs.runBilling(new Date());
    await subs.runBilling(new Date());
    expect((await eventsFor(created.id)).filter((e) => e === 'subscription.trial_will_end')).toHaveLength(1);
    expect((await row(created.id)).status).toBe('trialing');

    // The trial ends: the first period is charged, starting where the trial stopped.
    await rewind(created.id, 3 * DAY);
    expect(await subs.billOne(created.id, new Date())).toBe(true);
    const after = await subs.get(m.id, 'test', created.id);
    expect(after).toMatchObject({ status: 'active', cyclesPaid: 1 });
    expect(after.currentPeriodStart).toBe(after.trialEnd);
    expect(after.cycles[0]).toMatchObject({ number: 1, status: 'paid', amountDue: '10.00' });
  });

  it('at once on a method the customer already saved (the server-API path) — charged, or trialing', async () => {
    const m = await shop();
    // The customer saved a method at an ordinary checkout first.
    const s = await sessions.create(m, 'test', { amount: '5.00', customerEmail: 'saver@example.com', savePaymentMethod: true }, { source: 'api', createdBy: { kind: 'user', id: m.ownerUserId } });
    await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed', email: 'saver@example.com' });
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.createdFromPaymentId, (await db.db.select().from(payments).where(eq(payments.sessionId, s.id)))[0].id));
    const p = await plan(m, 'test');
    const charged = await subs.create(m, 'test', actorOf(m), { planId: p.id, customerId: mandate.customerId, mandateId: mandate.id });
    expect(charged).toMatchObject({ status: 'active', cyclesPaid: 1, mandateId: mandate.id });
    expect(charged.cycles[0]).toMatchObject({ status: 'paid', amountDue: '10.00' });

    const trial = await subs.create(m, 'test', actorOf(m), { planId: p.id, customerId: mandate.customerId, mandateId: mandate.id, trialDays: 3 });
    expect(trial).toMatchObject({ status: 'trialing', trialDays: 3, cycles: [] });

    // A mandate must be the customer's own.
    const other = await customersSvc.create(m.id, 'test', { email: 'other@example.com' });
    expect((await refusal(subs.create(m, 'test', actorOf(m), { planId: p.id, customerId: other.id, mandateId: mandate.id }))).details).toEqual([
      { issue: 'mandate_customer_mismatch' },
    ]);
  });

  it('lapses when nobody starts it within a day, and its open checkout closes with it', async () => {
    const m = await shop();
    const p = await plan(m, 'test');
    const created = await subs.create(m, 'test', actorOf(m), { planId: p.id, customer: { email: 'late@example.com' } });
    const s = await subs.openCheckout(tokenOf(created.url));
    await rewind(created.id, 24 * 3_600_000 + 1000);
    await subs.runBilling(new Date());
    expect(await row(created.id)).toMatchObject({ status: 'incomplete_expired', endedReason: 'incomplete_expired' });
    const [session] = await db.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, s.id));
    expect(session.status).toBe('expired');
    expect((await refusal(subs.openCheckout(tokenOf(created.url)))).details).toEqual([{ issue: 'subscription_ended' }]);
    expect(await eventsFor(created.id)).toEqual(['subscription.canceled', 'subscription.created']);
  });
});

describe('live subscriptions', () => {
  it('a wallet trial needs the subscriber, stepped up — then renews from their wallet and tells them on the bus', async () => {
    const m = await shop({ live: true });
    const p = await plan(m, 'live', { trialDays: 7 });
    const u = subscriber(100_00n);
    const created = await subs.create(m, 'live', actorOf(m), { planId: p.id, customer: { tag: u.handle } });
    const token = tokenOf(created.url);
    expect((await refusal(subs.startTrialFromPage(token, { test: true }, { method: 'wallet' }))).details).toEqual([{ field: 'mode', issue: 'live_session' }]);
    expect((await refusal(subs.startTrialFromPage(token, { payer: { userId: u.userId, stepUp: false } }, { method: 'wallet' }))).code).toBe('step_up_required');
    expect((await refusal(subs.startTrialFromPage(token, { payer: { userId: newId(), stepUp: true } }, { method: 'wallet' }))).details).toEqual([
      { issue: 'other_subscriber' },
    ]);
    await subs.startTrialFromPage(token, { payer: { userId: u.userId, stepUp: true } }, { method: 'wallet' });
    expect(await row(created.id)).toMatchObject({ status: 'trialing', userId: u.userId });

    await rewind(created.id, 5 * DAY);
    await subs.runBilling(new Date());
    const [notice] = await outboxFor(Topics.subscription.trialEnding, created.id);
    expect(notice).toMatchObject({ customerUserId: u.userId, planName: 'Pro', amount: '10.00', asset: 'USD', merchantName: 'Streamly' });
    expect(await relay.recipients(Topics.subscription.trialEnding, notice)).toEqual([{ userId: u.userId, template: 'merchant.subscription_trial_ending' }]);

    await rewind(created.id, 2 * DAY + 1000);
    await subs.billOne(created.id, new Date());
    const after = await subs.get(m.id, 'live', created.id);
    expect(after).toMatchObject({ status: 'active', cyclesPaid: 1 });
    // The money moved: S21 from the subscriber's wallet, and payments was told.
    const payment = (await db.db.select().from(payments).where(eq(payments.subscriptionId, created.id)))[0];
    expect(payment).toMatchObject({ status: 'succeeded', method: 'wallet', source: 'subscription', initiatedBy: 'merchant', userId: u.userId });
    expect(pay.payments.get(payment.id)).toMatchObject({ status: 'completed' });
    const [charged] = await outboxFor(Topics.subscription.charged, created.id);
    expect(charged).toMatchObject({ customerUserId: u.userId, paymentId: payment.id, amount: '10.00', cycle: 1, prorated: false });
    await contractsHold(created.id);
    expect(await relay.recipients(Topics.subscription.charged, charged)).toEqual([{ userId: u.userId, template: 'merchant.subscription_charged' }]);
    // The generic "a business charged you" is not sent as well.
    const succeeded = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.merchant.paymentSucceeded)))
      .map((r) => (r.payload as { payload: Record<string, unknown> }).payload)
      .find((x) => x.paymentId === payment.id)!;
    expect((await relay.recipients(Topics.merchant.paymentSucceeded, succeeded)).filter((r) => 'userId' in r && r.userId === u.userId)).toEqual([]);

    // The customer sees it among theirs; nobody else does.
    const mine = await subs.mine(u.userId);
    expect(mine.map((x) => x.id)).toContain(created.id);
    expect(mine.find((x) => x.id === created.id)!.merchant).toMatchObject({ name: 'Streamly' });
    expect((await refusal(subs.mineOne(newId(), created.id))).code).toBe('not_found');
  });

  it('a card trial verifies the card on the network first — a frozen one is refused, a good one kept sealed', async () => {
    const m = await shop({ live: true });
    const p = await plan(m, 'live', { trialDays: 3 });
    const u = subscriber();
    const frozen = card.add(u.userId, 100_00n, true);
    const good = card.add(u.userId, 100_00n);
    const created = await subs.create(m, 'live', actorOf(m), { planId: p.id, customer: { tag: u.handle } });
    const token = tokenOf(created.url);
    const no = await refusal(subs.startTrialFromPage(token, { payer: { userId: u.userId, stepUp: true } }, { method: 'card', cardId: frozen.cardId }));
    expect(no).toMatchObject({ code: 'declined', details: [{ issue: 'card_frozen' }] });
    await subs.startTrialFromPage(token, { payer: { userId: u.userId, stepUp: true } }, { method: 'card', cardId: good.cardId });
    const t = await row(created.id);
    const [mandate] = await db.db.select().from(paymentMandates).where(eq(paymentMandates.id, t.mandateId!));
    expect(mandate).toMatchObject({ method: 'card', createdVia: 'setup', cardLast4: good.last4, userId: u.userId });
    expect(mandate.cardTokenEnc).not.toContain('tok_');

    // At the end of the trial the card is charged merchant-initiated — no 3-D Secure, nobody present.
    await rewind(created.id, 3 * DAY + 1000);
    await subs.billOne(created.id, new Date());
    expect((await row(created.id)).status).toBe('active');
    const auth = [...card.auths.values()].find((a) => a.cardId === good.cardId)!;
    expect(auth).toMatchObject({ initiatedBy: 'merchant', status: 'captured', amount: '10.00' });
  });
});

describe('dunning', () => {
  it('a failed renewal goes past due, is retried on the schedule, and recovers when the money is there', async () => {
    const m = await shop({ live: true });
    const t = await liveTrial(m, { fund: 0n });
    await rewind(t.id, 7 * DAY + 1000);
    await subs.billOne(t.id, new Date());

    let s = await subs.get(m.id, 'live', t.id);
    expect(s).toMatchObject({ status: 'past_due', dunning: { attempts: 1, amountDue: '10.00', lastFailure: { code: 'insufficient_funds' } } });
    const [open] = (await cyclesOf(t.id)).filter((c) => c.status === 'open');
    expect(open.nextRetryAt!.getTime() - open.firstFailedAt!.getTime()).toBe(1 * DAY);
    expect(s.upcoming).toMatchObject({ retry: true, amount: '10.00' });
    const [failed] = await outboxFor(Topics.subscription.paymentFailed, t.id);
    expect(failed).toMatchObject({ attempt: 1, canceled: false, customerUserId: t.userId, amount: '10.00' });
    await contractsHold(t.id);
    const told = await relay.recipients(Topics.subscription.paymentFailed, failed);
    expect(told).toContainEqual({ userId: t.userId, template: 'merchant.subscription_payment_failed' });
    expect(told).toContainEqual({ userId: m.ownerUserId, template: 'merchant.subscription_payment_failed_team' });
    expect(await eventsFor(t.id)).toEqual(expect.arrayContaining(['subscription.payment_failed', 'subscription.updated']));

    // Not yet: the retry is a day after the failure.
    expect(await subs.billOne(t.id, new Date())).toBe(false);
    fund(money, t.userId, 'USD', 50_00n);
    await rewind(t.id, DAY + 1000);
    await subs.billOne(t.id, new Date());
    s = await subs.get(m.id, 'live', t.id);
    expect(s).toMatchObject({ status: 'active', pastDueSince: null, dunning: null });
    expect(s.cycles[0]).toMatchObject({ status: 'paid', attempts: 1 });
    expect(s.timeline.map((x) => x.type)).toContain('recovered');
  });

  it('ends the subscription after the last retry, and says so — to the customer and the business', async () => {
    const m = await shop({ live: true });
    await subs.updateSettings(m, actorOf(m), { retryDays: [1, 2] });
    expect(await subs.getSettings(m.id)).toMatchObject({ retryDays: [1, 2], finalAction: 'cancel', dayLengthSeconds: 60 });
    const t = await liveTrial(m, { fund: 0n });
    await rewind(t.id, 7 * DAY + 1000);
    await subs.billOne(t.id, new Date()); // attempt 1
    await rewind(t.id, DAY + 1000);
    await subs.billOne(t.id, new Date()); // attempt 2 (day 1)
    expect(await row(t.id)).toMatchObject({ status: 'past_due' });
    await rewind(t.id, DAY + 1000);
    await subs.billOne(t.id, new Date()); // attempt 3 (day 2) — the last

    const s = await subs.get(m.id, 'live', t.id);
    expect(s).toMatchObject({ status: 'canceled', endedReason: 'dunning', upcoming: null, dunning: null });
    expect(s.cycles[0]).toMatchObject({ status: 'uncollectible', attempts: 3 });
    const failures = await outboxFor(Topics.subscription.paymentFailed, t.id);
    expect(failures.map((f) => [f.attempt, f.canceled, f.nextRetryAt === null])).toEqual([
      [1, false, false],
      [2, false, false],
      [3, true, true],
    ]);
    expect(await relay.recipients(Topics.subscription.paymentFailed, failures[2])).toEqual(
      expect.arrayContaining([
        { userId: t.userId, template: 'merchant.subscription_ended_unpaid' },
        { userId: m.ownerUserId, template: 'merchant.subscription_lost' },
      ]),
    );
    const events = await eventsFor(t.id);
    expect(events.filter((e) => e === 'subscription.payment_failed')).toHaveLength(3);
    expect(events.filter((e) => e === 'subscription.canceled')).toHaveLength(1);
    expect((await refusal(subs.updateSettings(m, actorOf(m), { retryDays: [3, 2] }))).details).toEqual([{ field: 'retryDays', issue: 'malformed' }]);
  });

  it('treats a revoked method as a failed attempt, and the customer can fix it with a new one', async () => {
    const m = await shop({ live: true });
    const t = await liveTrial(m, { fund: 100_00n });
    const before = await row(t.id);
    await customersSvc.revokeMine(t.userId, before.mandateId!);
    await rewind(t.id, 7 * DAY + 1000);
    await subs.billOne(t.id, new Date());
    expect(await subs.get(m.id, 'live', t.id)).toMatchObject({ status: 'past_due', dunning: { attempts: 1, lastFailure: { code: 'mandate_revoked' } } });
    // No payment was attempted on a method that was withdrawn.
    expect(await db.db.select().from(payments).where(eq(payments.subscriptionId, t.id))).toEqual([]);

    expect((await refusal(subs.updateMethodMine({ userId: t.userId, stepUp: false }, t.id, { method: 'wallet' }))).code).toBe('step_up_required');
    const fixed = await subs.updateMethodMine({ userId: t.userId, stepUp: true }, t.id, { method: 'wallet' });
    expect(fixed).toMatchObject({ status: 'active', paymentMethod: { createdVia: 'setup', method: 'wallet' } });
    expect(fixed.mandateId).not.toBe(before.mandateId);
  });

  it('the customer can pay what is overdue at a checkout; a payment that lands after the bill was settled becomes credit', async () => {
    const m = await shop();
    const { sub, token } = await startedTest(m);
    await rewind(sub.id, 30 * DAY + 1000);
    await subs.testAdvance(m, 'test', sub.id, { outcome: 'decline' });
    expect(await subs.get(m.id, 'test', sub.id)).toMatchObject({ status: 'past_due' });
    expect(await subs.publicView(token)).toMatchObject({ action: 'pay', dunning: { amountDue: '10.00' } });

    // Two ways to pay at once: the customer opens a checkout, and the retry gets there first.
    const s = await subs.openCheckout(token);
    await subs.testAdvance(m, 'test', sub.id, { outcome: 'succeed' });
    expect(await subs.get(m.id, 'test', sub.id)).toMatchObject({ status: 'active', balance: '0.00' });
    await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
    const after = await subs.get(m.id, 'test', sub.id);
    expect(after).toMatchObject({ status: 'active', balance: '10.00' });
    expect(after.timeline.map((x) => x.type)).toContain('payment_credited');
    // The credit pays the next renewal.
    expect(after.upcoming).toMatchObject({ amount: '0.00' });
    await rewind(sub.id, 30 * DAY + 1000);
    await subs.billOne(sub.id, new Date());
    const renewed = await subs.get(m.id, 'test', sub.id);
    expect(renewed).toMatchObject({ status: 'active', balance: '0.00', cyclesPaid: 3 });
    expect(renewed.cycles[0]).toMatchObject({ status: 'paid', amountDue: '0.00', balanceApplied: '10.00', paymentId: null });
  });
});

describe("test mode's clock", () => {
  it('moves one subscription forward to its next billing moment, so the next period is a whole one from now', async () => {
    const m = await shop();
    const { sub } = await startedTest(m);
    const before = Date.now();
    const advanced = await subs.testAdvance(m, 'test', sub.id, { outcome: 'succeed' });
    expect(advanced).toMatchObject({ status: 'active', cyclesPaid: 2 });
    const start = new Date(advanced.currentPeriodStart!).getTime();
    expect(start).toBeGreaterThanOrEqual(before - 1000);
    expect(new Date(advanced.currentPeriodEnd!).getTime() - start).toBe(30 * DAY);
    // A retry is brought forward the same way, and keeps its place in the schedule.
    const declined = await subs.testAdvance(m, 'test', sub.id, { outcome: 'decline' });
    expect(declined).toMatchObject({ status: 'past_due', dunning: { attempts: 1 } });
    const recovered = await subs.testAdvance(m, 'test', sub.id, { outcome: 'succeed' });
    expect(recovered).toMatchObject({ status: 'active', cyclesPaid: 3 });
    expect((await refusal(subs.testAdvance(m, 'live', sub.id, {}))).details).toEqual([{ field: 'mode', issue: 'test_only' }]);
  });
});

describe('changing plans', () => {
  async function halfway(id: string) {
    const now = Date.now();
    await db.db
      .update(subscriptions)
      .set({ currentPeriodStart: new Date(now - 15 * DAY), currentPeriodEnd: new Date(now + 15 * DAY), billingAnchor: new Date(now - 15 * DAY), nextBillingAt: new Date(now + 15 * DAY) })
      .where(eq(subscriptions.id, id));
  }
  const cents = (v: string) => Math.round(Number(v) * 100);

  it('prorates an upgrade: the unused half is credited, the rest charged now, and the switch happens on success', async () => {
    const m = await shop();
    const { sub } = await startedTest(m);
    const pro = await plan(m, 'test', { name: 'Business', amount: '30.00' });
    await halfway(sub.id);
    const changed = await subs.change(m, 'test', actorOf(m), sub.id, { planId: pro.id });
    expect(changed).toMatchObject({ plan: { id: pro.id }, amount: '30.00', status: 'active', balance: '0.00' });
    const proration = changed.cycles.find((c) => c.kind === 'proration')!;
    expect(proration.status).toBe('paid');
    // 15.00 for the rest of the period on the new plan, less 5.00 unused of the old — to the cent or one either side of it.
    expect(Math.abs(cents(proration.amountDue) - 1000)).toBeLessThanOrEqual(1);
    expect(cents(proration.amount) - cents(proration.balanceApplied)).toBe(cents(proration.amountDue));
    expect(changed.timeline.map((x) => x.type)).toEqual(expect.arrayContaining(['change_requested', 'plan_changed']));
  });

  it('turns a downgrade into credit, and a change of period into a new period now', async () => {
    const m = await shop();
    const { sub } = await startedTest(m, {}, { amount: '30.00' });
    const basic = await plan(m, 'test', { name: 'Basic', amount: '10.00' });
    await halfway(sub.id);
    const down = await subs.change(m, 'test', actorOf(m), sub.id, { planId: basic.id });
    expect(down).toMatchObject({ plan: { id: basic.id } });
    expect(Math.abs(cents(down.balance) - 1000)).toBeLessThanOrEqual(1);
    expect(down.cycles.filter((c) => c.kind === 'proration')).toEqual([]);

    const yearly = await plan(m, 'test', { name: 'Annual', amount: '100.00', interval: 'year' });
    const before = Date.now();
    const annual = await subs.change(m, 'test', actorOf(m), sub.id, { planId: yearly.id });
    const start = new Date(annual.currentPeriodStart!).getTime();
    expect(start).toBeGreaterThanOrEqual(before);
    expect(new Date(annual.currentPeriodEnd!).getTime() - start).toBe(365 * DAY);
    const charged = annual.cycles.find((c) => c.kind === 'proration')!;
    // 100.00 for a new year, less the credit and what was left of the month.
    expect(charged.status).toBe('paid');
    expect(cents(charged.amount)).toBe(10000);
  });

  it('can wait for the renewal instead, and is refused while a payment is overdue', async () => {
    const m = await shop();
    const { sub } = await startedTest(m);
    const next = await plan(m, 'test', { name: 'Plus', amount: '15.00', proration: 'none' });
    const scheduled = await subs.change(m, 'test', actorOf(m), sub.id, { planId: next.id, quantity: 2 });
    expect(scheduled).toMatchObject({ plan: { id: sub.plan.id }, pendingChange: { planId: next.id, planName: 'Plus', quantity: 2 }, upcoming: { amount: '30.00' } });
    await rewind(sub.id, 30 * DAY + 1000);
    await subs.billOne(sub.id, new Date());
    const renewed = await subs.get(m.id, 'test', sub.id);
    expect(renewed).toMatchObject({ plan: { id: next.id }, quantity: 2, pendingChange: null, amount: '30.00' });
    expect(renewed.cycles[0]).toMatchObject({ number: 2, planId: next.id, amountDue: '30.00', status: 'paid' });

    await rewind(sub.id, 30 * DAY + 1000);
    await subs.testAdvance(m, 'test', sub.id, { outcome: 'decline' });
    expect((await refusal(subs.change(m, 'test', actorOf(m), sub.id, { quantity: 3 }))).details).toEqual([{ issue: 'past_due' }]);
    expect((await refusal(subs.change(m, 'test', actorOf(m), sub.id, {}))).details).toEqual([{ issue: 'past_due' }]);
  });

  it('leaves the plan alone when the prorated charge fails', async () => {
    const m = await shop({ live: true });
    const t = await liveTrial(m, { fund: 10_00n });
    await rewind(t.id, 7 * DAY + 1000);
    await subs.billOne(t.id, new Date()); // the first period takes the whole 10.00
    expect((await row(t.id)).status).toBe('active');
    const big = await plan(m, 'live', { name: 'Max', amount: '90.00' });
    const no = await refusal(subs.change(m, 'live', actorOf(m), t.id, { planId: big.id }));
    expect(no.code).toBe('declined');
    expect(no.message).toContain('The plan was not changed');
    const after = await subs.get(m.id, 'live', t.id);
    expect(after).toMatchObject({ plan: { id: t.plan.id }, status: 'active' });
    expect(after.cycles.find((c) => c.kind === 'proration')).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('switches outright during a trial, and refuses another currency', async () => {
    const m = await shop();
    const p = await plan(m, 'test', { trialDays: 5 });
    const created = await subs.create(m, 'test', actorOf(m), { planId: p.id, customer: { email: 'switch@example.com' } });
    await subs.startTrialFromPage(tokenOf(created.url), { test: true }, { method: 'wallet' });
    const other = await plan(m, 'test', { name: 'Team', amount: '25.00' });
    expect(await subs.change(m, 'test', actorOf(m), created.id, { planId: other.id })).toMatchObject({ plan: { id: other.id }, status: 'trialing', upcoming: { amount: '25.00' } });
    const pkr = await plan(m, 'test', { name: 'Local', amount: '2500.00', asset: 'PKR' });
    expect((await refusal(subs.change(m, 'test', actorOf(m), created.id, { planId: pkr.id }))).details).toEqual([{ issue: 'currency_mismatch' }]);
  });
});

describe('cancelling', () => {
  it('at the end of the period: nothing more is charged, it can be resumed until then, and then it ends', async () => {
    const m = await shop();
    const { sub } = await startedTest(m);
    const scheduled = await subs.cancel(m, 'test', actorOf(m), sub.id, { atPeriodEnd: true, reason: 'Too expensive' });
    expect(scheduled).toMatchObject({ status: 'active', cancelAtPeriodEnd: true, cancelReason: 'Too expensive', upcoming: null });
    expect(await subs.resume(m, 'test', actorOf(m), sub.id)).toMatchObject({ cancelAtPeriodEnd: false, upcoming: { amount: '10.00' } });
    await subs.cancel(m, 'test', actorOf(m), sub.id, { atPeriodEnd: true });
    const paymentsBefore = (await db.db.select().from(payments).where(eq(payments.subscriptionId, sub.id))).length;
    await rewind(sub.id, 30 * DAY + 1000);
    await subs.billOne(sub.id, new Date());
    expect(await subs.get(m.id, 'test', sub.id)).toMatchObject({ status: 'canceled', endedReason: 'merchant' });
    expect((await db.db.select().from(payments).where(eq(payments.subscriptionId, sub.id))).length).toBe(paymentsBefore);
    expect((await refusal(subs.resume(m, 'test', actorOf(m), sub.id))).details).toEqual([{ issue: 'subscription_ended' }]);
  });

  it('now: a bill being chased is written off', async () => {
    const m = await shop();
    const { sub } = await startedTest(m);
    await rewind(sub.id, 30 * DAY + 1000);
    await subs.testAdvance(m, 'test', sub.id, { outcome: 'decline' });
    expect((await refusal(subs.cancel(m, 'test', actorOf(m), sub.id, { atPeriodEnd: true }))).details).toEqual([{ issue: 'past_due' }]);
    const ended = await subs.cancel(m, 'test', actorOf(m), sub.id, {});
    expect(ended).toMatchObject({ status: 'canceled', endedReason: 'merchant', dunning: null });
    expect(ended.cycles[0]).toMatchObject({ status: 'void' });
    // Ending twice is a no-op, not an error.
    expect(await subs.cancel(m, 'test', actorOf(m), sub.id, {})).toMatchObject({ status: 'canceled' });
  });

  it('by the customer: at the end of what they paid for — a trial ends without a charge', async () => {
    const m = await shop({ live: true });
    const t = await liveTrial(m, { fund: 100_00n });
    const mine = await subs.cancelMine(t.userId, t.id, 'Not using it');
    expect(mine).toMatchObject({ cancelAtPeriodEnd: true, cancelRequestedBy: 'customer', upcoming: null });
    expect(await subs.resumeMine(t.userId, t.id)).toMatchObject({ cancelAtPeriodEnd: false });
    await subs.cancelMine(t.userId, t.id);
    await rewind(t.id, 7 * DAY + 1000);
    await subs.billOne(t.id, new Date());
    expect(await row(t.id)).toMatchObject({ status: 'canceled', endedReason: 'customer' });
    expect(await db.db.select().from(payments).where(eq(payments.subscriptionId, t.id))).toEqual([]);
    expect((await refusal(subs.cancelMine(newId(), t.id))).code).toBe('not_found');
  });
});

describe('the business view', () => {
  it('counts MRR, states and what is at risk, and lists the dunning queue', async () => {
    const m = await shop();
    await startedTest(m, {}, { amount: '12.00', interval: 'year' });
    await startedTest(m, { quantity: 2 });
    const { sub } = await startedTest(m);
    await rewind(sub.id, 30 * DAY + 1000);
    await subs.testAdvance(m, 'test', sub.id, { outcome: 'decline' });
    const summary = await subs.summary(m.id, 'test');
    // 12.00/year = 1.00 a month; 2 × 10.00; and the past-due one's 10.00 still counts.
    expect(summary.data).toEqual([expect.objectContaining({ asset: 'USD', mrr: '31.00', active: 2, pastDue: 1, atRisk: { count: 1, amount: '10.00' } })]);
    expect(summary.counts).toMatchObject({ active: 2, past_due: 1 });
    const dunning = await subs.dunning(m.id, 'test');
    expect(dunning.data.map((x) => x.id)).toEqual([sub.id]);
    expect(dunning.schedule.retryDays).toEqual([1, 3, 5, 7]);
    const listed = await subs.list(m.id, 'test', { status: 'past_due' });
    expect(listed.data.map((x) => x.id)).toEqual([sub.id]);
    expect((await refusal(subs.list(m.id, 'test', { status: 'paused' }))).details).toEqual([{ field: 'status', issue: 'malformed' }]);
    // Another business sees none of it.
    expect((await refusal(subs.get((await shop()).id, 'test', sub.id))).code).toBe('not_found');
  });

  it('pauses billing while the business is suspended, rather than running its customers out of retries', async () => {
    const m = await shop();
    const { sub } = await startedTest(m);
    await db.db.update(merchants).set({ status: 'suspended' }).where(eq(merchants.id, m.id));
    await rewind(sub.id, 30 * DAY + 1000);
    expect(await subs.billOne(sub.id, new Date())).toBe(false);
    const r = await row(sub.id);
    expect(r.status).toBe('active');
    expect(r.nextBillingAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await db.db.select().from(subscriptionCycles).where(and(eq(subscriptionCycles.subscriptionId, sub.id), eq(subscriptionCycles.status, 'open')))).toEqual([]);
  });

  it('runs on the leader-locked job', async () => {
    const job = new SubscriptionsJob(db, subs);
    await (job as unknown as { tick: () => Promise<void> }).tick();
    job.onModuleDestroy();
  });
});
