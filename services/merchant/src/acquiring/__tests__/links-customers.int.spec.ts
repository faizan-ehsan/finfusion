import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import { apiIdempotency, merchants, paymentLinks } from '../../db/schema.js';
import { CheckoutSettingsService } from '../settings.service.js';
import { CheckoutSessionsService } from '../sessions.service.js';
import { CustomersService } from '../customers.service.js';
import { SandboxClock } from '../sandbox-clock.js';
import { AcquiringService } from '../acquiring.service.js';
import { LinksService } from '../links.service.js';
import { CheckoutPageService } from '../checkout-page.service.js';
import { ApiIdempotencyService, stableJson } from '../idempotency.service.js';
import { PaymentQueriesService } from '../payment-queries.service.js';
import { RefundsService } from '../refunds.service.js';
import {
  closeMerchantDb,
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
 * The reusable ways into a checkout — payment links, static QR codes, pay
 * buttons, the point of sale — and the records around a payment: customers,
 * checkout settings, the event log and server-API idempotency.
 */

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let pay: FakePayments;
let card: FakeCard;
let merchantsSvc: MerchantsService;
let settings: CheckoutSettingsService;
let sessions: CheckoutSessionsService;
let customersSvc: CustomersService;
let acquiring: AcquiringService;
let links: LinksService;
let page: CheckoutPageService;
let idem: ApiIdempotencyService;
let queries: PaymentQueriesService;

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
  settings = new CheckoutSettingsService(db);
  customersSvc = new CustomersService(db, new ProfileClient());
  const clock = new SandboxClock();
  merchantsSvc = new MerchantsService(db, new MerchantAccess(db), moneyClient, new KycClient());
  sessions = new CheckoutSessionsService(db, moneyClient, settings, metrics);
  acquiring = new AcquiringService(db, moneyClient, new PaymentsClient(), new CardClient(), customersSvc, sessions, clock, metrics);
  links = new LinksService(db, moneyClient, sessions, settings);
  page = new CheckoutPageService(db, moneyClient, sessions, settings);
  idem = new ApiIdempotencyService(db);
  queries = new PaymentQueriesService(db, moneyClient, new RefundsService(db, moneyClient, new PaymentsClient(), new CardClient(), metrics), clock);
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close()]);
  await closeMerchantDb();
});

async function shop() {
  const owner = newId();
  const created = await merchantsSvc.create(owner, { displayName: 'Links & Buttons', country: 'PK' });
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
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

describe('payment links and static QR codes', () => {
  it('open a fresh session at the link’s price, and count a use only when paid', async () => {
    const m = await shop();
    const link = await links.createLink(m, 'test', m.ownerUserId, { title: 'Chai for two', amount: '7.00', maxUses: 1 });
    expect(link).toMatchObject({ kind: 'link', amount: '7.00', uses: 0, active: true });
    expect(link.url).toMatch(new RegExp(`/checkout/l/${link.slug}$`));
    const pub = await links.publicLink(link.slug);
    expect(pub).toMatchObject({ title: 'Chai for two', amount: '7.00', available: true, merchant: { name: 'Links & Buttons' } });

    const s = await links.openLink(link.slug, {});
    expect(s).toMatchObject({ source: 'link', amount: '7.00', description: 'Chai for two' });
    expect((await links.getLink(m.id, 'test', link.id)).uses).toBe(0);
    await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
    const after = await links.getLink(m.id, 'test', link.id);
    expect(after).toMatchObject({ uses: 1, active: false });
    expect((await refusal(links.openLink(link.slug, {}))).details?.[0]?.issue).toBe('link_unavailable');
  });

  it('let the customer type the amount on a static QR code, inside its range', async () => {
    const m = await shop();
    const qr = await links.createLink(m, 'test', m.ownerUserId, { kind: 'static_qr', title: 'Counter 1', minAmount: '1.00', maxAmount: '500.00' });
    expect(qr).toMatchObject({ kind: 'static_qr', amount: null, minAmount: '1.00', maxAmount: '500.00' });
    expect((await refusal(links.openLink(qr.slug, {}))).details?.[0]?.issue).toBe('malformed');
    expect((await refusal(links.openLink(qr.slug, { amount: '0.99' }))).details?.[0]?.issue).toBe('below_minimum');
    expect((await refusal(links.openLink(qr.slug, { amount: '501.00' }))).details?.[0]?.issue).toBe('above_maximum');
    const s = await links.openLink(qr.slug, { amount: '42.50' });
    expect(s).toMatchObject({ source: 'pos', amount: '42.50' });
    expect(
      (await refusal(links.createLink(m, 'test', m.ownerUserId, { kind: 'static_qr', title: 'X', amount: '5.00' }))).details?.[0]?.issue,
    ).toBe('static_qr_open_amount');
  });

  it('can be switched off or expire, and say so', async () => {
    const m = await shop();
    const link = await links.createLink(m, 'test', m.ownerUserId, { title: 'Donation', minAmount: '1.00' });
    await links.updateLink(m.id, 'test', link.id, m.ownerUserId, { active: false });
    expect((await links.publicLink(link.slug)).unavailableReason).toMatch(/switched off/);
    await links.updateLink(m.id, 'test', link.id, m.ownerUserId, { active: true });
    await db.db.update(paymentLinks).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(paymentLinks.id, link.id));
    expect((await links.publicLink(link.slug)).unavailableReason).toMatch(/expired/);
    expect((await refusal(links.publicLink('nope'))).code).toBe('not_found');
    expect((await refusal(links.createLink(m, 'test', m.ownerUserId, { title: 'x', amount: '5.00', minAmount: '1.00' }))).details?.[0]?.issue).toBe('fixed_and_range');
    expect((await refusal(links.createLink(m, 'test', m.ownerUserId, { title: 'x', expiresAt: '2001-01-01' }))).code).toBe('validation_error');
  });

  it('are listed per merchant and mode, and a stranger’s id is not found', async () => {
    const m = await shop();
    await links.createLink(m, 'test', m.ownerUserId, { title: 'One', amount: '1.00' });
    await links.createLink(m, 'test', m.ownerUserId, { title: 'Two', amount: '2.00' });
    expect((await links.listLinks(m.id, 'test', {})).data.map((l) => l.title).sort()).toEqual(['One', 'Two']);
    expect((await links.listLinks(m.id, 'live', {})).data).toHaveLength(0);
    const other = await shop();
    const theirs = await links.createLink(other, 'test', other.ownerUserId, { title: 'Theirs', amount: '1.00' });
    expect((await refusal(links.getLink(m.id, 'test', theirs.id))).code).toBe('not_found');
  });
});

describe('pay buttons', () => {
  it('only open sessions from the origins the merchant allowed, at the button’s price', async () => {
    const m = await shop();
    const b = await links.createButton(m, 'test', m.ownerUserId, {
      name: 'Buy the mug',
      label: 'buy',
      amount: '15.00',
      allowedOrigins: ['https://shop.example', 'http://localhost:4000'],
      style: { color: 'black', shape: 'pill' },
    });
    expect(b).toMatchObject({ label: 'buy', amount: '15.00', allowedOrigins: ['https://shop.example', 'http://localhost:4000'] });
    expect(b.embed).toContain(`data-button="${b.id}"`);
    expect((await links.publicButton(b.id, 'https://shop.example')).amount).toBe('15.00');
    expect((await refusal(links.publicButton(b.id, 'https://evil.example'))).code).toBe('not_found');
    expect((await refusal(links.buttonSession(b.id, undefined, {}))).code).toBe('not_found');
    const s = await links.buttonSession(b.id, 'https://shop.example', {});
    expect(s).toMatchObject({ source: 'button', amount: '15.00' });

    await links.updateButton(m.id, 'test', b.id, m.ownerUserId, { active: false });
    expect((await refusal(links.buttonSession(b.id, 'https://shop.example', {}))).details?.[0]?.issue).toBe('button_inactive');
    expect((await links.listButtons(m.id, 'test', {})).data).toHaveLength(1);
  });

  it('refuse a vague origin, an unknown style and a plain-http origin in live mode', async () => {
    const m = await shop();
    const bad = (input: Record<string, unknown>, mode: 'test' | 'live' = 'test') =>
      refusal(links.createButton(m, mode, m.ownerUserId, { name: 'B', amount: '1.00', ...input }));
    expect((await bad({ allowedOrigins: ['https://shop.example/checkout'] })).code).toBe('validation_error');
    expect((await bad({ allowedOrigins: ['not a url'] })).code).toBe('validation_error');
    expect((await bad({ style: { color: 'hotpink' } })).code).toBe('validation_error');
    expect((await bad({ label: 'grab' })).code).toBe('validation_error');
    expect((await bad({ allowedOrigins: ['http://localhost:4000'] }, 'live')).code).toBe('validation_error');
  });
});

describe('the point of sale', () => {
  it('opens a fifteen-minute in-store session', async () => {
    const m = await shop();
    const s = await links.posSession(m, 'test', m.ownerUserId, { amount: '12.50', reference: 'TILL-7' });
    expect(s).toMatchObject({ source: 'pos', amount: '12.50', orderReference: 'TILL-7', description: 'In-store purchase' });
    const minutes = (Date.parse(s.expiresAt) - Date.parse(s.createdAt)) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);
  });

  it('lets the till call a sale off — its own sessions only', async () => {
    const m = await shop();
    const s = await links.posSession(m, 'test', m.ownerUserId, { amount: '3.00' });
    expect(await links.posCancel(m.id, 'test', s.id)).toMatchObject({ id: s.id, status: 'expired' });
    // Calling it off twice is calm, not an error.
    expect(await links.posCancel(m.id, 'test', s.id)).toMatchObject({ status: 'expired' });
    // A checkout the website made is not the till's to close.
    const online = await sessions.create(m, 'test', { amount: '3.00' }, { source: 'api', createdBy: { kind: 'system', id: null } });
    expect((await refusal(links.posCancel(m.id, 'test', online.id))).code).toBe('not_found');
    expect((await sessions.get(m.id, 'test', online.id)).status).toBe('open');
    // Nor is another mode's.
    expect((await refusal(links.posCancel(m.id, 'live', s.id))).code).toBe('not_found');
  });
});

describe('customers', () => {
  it('are created, found, edited and kept apart by merchant and mode', async () => {
    const m = await shop();
    const c = await customersSvc.create(m.id, 'test', { email: 'ayesha@example.com', name: 'Ayesha', externalRef: 'crm-1', metadata: { tier: 'gold' } });
    expect(c).toMatchObject({ email: 'ayesha@example.com', finfusionAccount: false, metadata: { tier: 'gold' } });
    expect((await refusal(customersSvc.create(m.id, 'test', { externalRef: 'crm-1' }))).details?.[0]?.issue).toBe('duplicate');
    // The same reference is fine in live mode, and at another merchant.
    await customersSvc.create(m.id, 'live', { externalRef: 'crm-1' });
    const updated = await customersSvc.update(m.id, 'test', c.id, { phone: '+92 300 1234567', name: null });
    expect(updated).toMatchObject({ phone: '+92 300 1234567', name: null });
    expect((await customersSvc.list(m.id, 'test', { search: 'ayesha' })).data).toHaveLength(1);
    expect((await customersSvc.list(m.id, 'test', { email: 'AYESHA@example.com' })).data).toHaveLength(1);
    expect((await refusal(customersSvc.get(m.id, 'live', c.id))).code).toBe('not_found');
    expect((await refusal(customersSvc.create(m.id, 'test', { email: 'not-an-email' }))).code).toBe('validation_error');
    expect((await refusal(customersSvc.create(m.id, 'test', { metadata: { a: 1 } }))).code).toBe('validation_error');
  });

  it('let a customer see and revoke what they saved with businesses — only their own', async () => {
    const m = await shop();
    const t = await sessions.create(m, 'test', { amount: '2.00', savePaymentMethod: true }, { source: 'api', createdBy: { kind: 'system', id: null } });
    await acquiring.testPay(t.id, { method: 'card', outcome: 'succeed', email: 'saver@example.com' });
    const [cust] = (await customersSvc.list(m.id, 'test', { email: 'saver@example.com' })).data;
    const [mandate] = await customersSvc.mandatesFor(m.id, 'test', cust.id);
    expect(mandate).toMatchObject({ method: 'card', status: 'active', card: { last4: '4242' } });
    // A test mandate is not in anybody's personal list.
    expect(await customersSvc.mine(newId())).toEqual([]);
    const revoked = await customersSvc.revokeByMerchant(m.id, 'test', mandate.id);
    expect(revoked).toMatchObject({ status: 'revoked', revokedBy: 'merchant' });
    // Idempotent.
    expect((await customersSvc.revokeByMerchant(m.id, 'test', mandate.id)).status).toBe('revoked');
    expect((await refusal(customersSvc.revokeMine(newId(), mandate.id))).code).toBe('not_found');
  });
});

describe('checkout settings', () => {
  it('default sensibly, change within their rules, and reach the hosted page', async () => {
    const m = await shop();
    expect(await settings.get(m.id)).toMatchObject({ defaultMethods: ['wallet', 'card'], sessionTtlMinutes: 60, updatedAt: null });
    const s1 = await settings.put(m.id, m.ownerUserId, { accentColor: '#0EA5E9', customMessage: 'Thanks for shopping local', defaultMethods: ['wallet'], sessionTtlMinutes: 30 });
    expect(s1).toMatchObject({ accentColor: '#0EA5E9', defaultMethods: ['wallet'], sessionTtlMinutes: 30 });
    const s = await sessions.create(m, 'test', { amount: '3.00' }, { source: 'api', createdBy: { kind: 'system', id: null } });
    expect(s.allowedMethods).toEqual(['wallet']);
    const v = await page.view(s.id);
    expect(v.merchant).toMatchObject({ accentColor: '#0EA5E9', customMessage: 'Thanks for shopping local', verified: false });
    expect(v.testOutcomes).toEqual(['succeed', 'decline', 'three_ds']);
    expect((await settings.put(m.id, m.ownerUserId, { sessionTtlMinutes: null })).sessionTtlMinutes).toBe(60);
    for (const bad of [{ accentColor: 'blue' }, { logoUrl: 'http://x.example/logo.png' }, { sessionTtlMinutes: 2 }, { defaultMethods: [] }]) {
      expect((await refusal(settings.put(m.id, m.ownerUserId, bad))).code).toBe('validation_error');
    }
  });
});

describe('the event log', () => {
  it('lists what webhooks will deliver, filterable by type and object', async () => {
    const m = await shop();
    const s = await sessions.create(m, 'test', { amount: '3.00' }, { source: 'api', createdBy: { kind: 'system', id: null } });
    await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
    const all = await queries.events(m.id, 'test', {});
    expect(all.data.map((e) => e.type)).toEqual(expect.arrayContaining(['payment.succeeded', 'checkout.session.completed']));
    const completed = await queries.events(m.id, 'test', { type: 'checkout.session.completed', objectId: s.id });
    expect(completed.data).toHaveLength(1);
    expect((await queries.events(m.id, 'live', {})).data).toHaveLength(0);
  });
});

describe('the dashboard, and the payments table’s filters (P6.10)', () => {
  const system = { source: 'api' as const, createdBy: { kind: 'system' as const, id: null } };

  it('totals each currency over the window, with every day present and nothing from the other mode', async () => {
    const m = await shop();
    const s1 = await sessions.create(m, 'test', { amount: '25.00' }, system);
    await acquiring.testPay(s1.id, { method: 'wallet', outcome: 'succeed' });
    const s2 = await sessions.create(m, 'test', { amount: '10.00' }, system);
    await acquiring.testPay(s2.id, { method: 'card', outcome: 'succeed' });
    const s3 = await sessions.create(m, 'test', { amount: '5.00' }, system);
    // A decline is the customer's answer, and the payment row records it as failed.
    expect(await refusal(acquiring.testPay(s3.id, { method: 'wallet', outcome: 'decline' }))).toBeInstanceOf(DomainError);
    const till = await sessions.create(m, 'test', { amount: '7.50' }, { ...system, source: 'pos' as const });
    await acquiring.testPay(till.id, { method: 'card', outcome: 'succeed' });

    const o = await queries.overview(m.id, 'test', { days: '7' });
    expect(o).toMatchObject({ object: 'overview', mode: 'test', days: 7 });
    const [usd] = o.currencies;
    // 25.00 + 10.00 + 7.50 succeeded; the declined 5.00 counts against the success rate only.
    expect(usd).toMatchObject({ asset: 'USD', tpv: '42.50', payments: 3, failed: 1, successRate: 75, averageTicket: '14.16', refunded: '0.00' });
    expect(BigInt(usd.fees.replace('.', '')) + BigInt(usd.net.replace('.', ''))).toBeLessThanOrEqual(4250n);
    expect(usd.series).toHaveLength(7);
    expect(usd.series.map((d) => d.date)).toEqual([...usd.series.map((d) => d.date)].sort());
    expect(usd.series.at(-1)).toMatchObject({ date: o.to, tpv: '42.50', payments: 3 });
    expect(usd.series.slice(0, 6).every((d) => d.tpv === '0.00' && d.payments === 0)).toBe(true);
    expect(usd.byMethod).toEqual([
      { method: 'card', payments: 2, tpv: '17.50' },
      { method: 'wallet', payments: 1, tpv: '25.00' },
    ]);
    expect(usd.bySource).toEqual([
      { source: 'api', payments: 2, tpv: '35.00' },
      { source: 'pos', payments: 1, tpv: '7.50' },
    ]);
    expect(o.recentPayments).toHaveLength(4);
    expect(o.recentPayments[0].amount).toBe('7.50');

    expect((await queries.overview(m.id, 'live', {})).currencies).toEqual([]);
    expect((await queries.overview(m.id, 'test', {})).days).toBe(30);
    expect((await refusal(queries.overview(m.id, 'test', { days: '14' }))).code).toBe('validation_error');
  });

  it('filter payments by where they came from and by UTC day, both ends included', async () => {
    const m = await shop();
    const s = await sessions.create(m, 'test', { amount: '4.00' }, system);
    await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
    const till = await sessions.create(m, 'test', { amount: '7.50' }, { ...system, source: 'pos' as const });
    await acquiring.testPay(till.id, { method: 'card', outcome: 'succeed' });
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

    const pos = await queries.list(m.id, 'test', { source: 'pos' });
    expect(pos.data.map((p) => p.amount)).toEqual(['7.50']);
    expect((await queries.list(m.id, 'test', { from: today, to: today })).data).toHaveLength(2);
    expect((await queries.list(m.id, 'test', { from: tomorrow })).data).toHaveLength(0);
    expect((await queries.list(m.id, 'test', { to: today, source: 'api' })).data.map((p) => p.amount)).toEqual(['4.00']);
    for (const bad of [{ source: 'shop' }, { from: '2026-13-01' }, { from: '15/10/2026' }, { from: tomorrow, to: today }]) {
      expect((await refusal(queries.list(m.id, 'test', bad))).code, JSON.stringify(bad)).toBe('validation_error');
    }
  });
});

describe('server-API idempotency', () => {
  const scope = (merchantId: string) => ({ merchantId, mode: 'test' as const, route: 'refunds.create' });

  it('answers a retry with the first answer, and refuses the same key with a different body', async () => {
    const m = await shop();
    let runs = 0;
    const work = async () => ({ n: ++runs });
    const first = await idem.run(scope(m.id), 'key-00000001', { a: 1, b: 2 }, work, { required: true });
    const again = await idem.run(scope(m.id), 'key-00000001', { b: 2, a: 1 }, work, { required: true });
    expect(again).toEqual(first);
    expect(runs).toBe(1);
    expect((await refusal(idem.run(scope(m.id), 'key-00000001', { a: 2 }, work, { required: true }))).code).toBe('idempotency_conflict');
  });

  it('replays a refusal as the same refusal, and releases the key after an outage', async () => {
    const m = await shop();
    const refuse = () => Promise.reject(new DomainError('declined', 'no', [{ issue: 'nope' }]));
    await refusal(idem.run(scope(m.id), 'key-00000002', {}, refuse, { required: true }));
    const replayed = await refusal(idem.run(scope(m.id), 'key-00000002', {}, () => Promise.resolve('ok'), { required: true }));
    expect(replayed).toMatchObject({ code: 'declined', details: [{ issue: 'nope' }] });

    await expect(idem.run(scope(m.id), 'key-00000003', {}, () => Promise.reject(new Error('socket hang up')), { required: true })).rejects.toThrow();
    expect(await idem.run(scope(m.id), 'key-00000003', {}, () => Promise.resolve('second try'), { required: true })).toBe('second try');
  });

  it('does not keep a step-up refusal: the same request, retried once the person has confirmed, runs', async () => {
    const m = await shop();
    const needsStepUp = () => Promise.reject(new DomainError('step_up_required', 'Confirm it is you'));
    expect((await refusal(idem.run(scope(m.id), 'key-stepup-01', { amount: '1.00' }, needsStepUp, { required: true }))).code).toBe('step_up_required');
    expect(await idem.run(scope(m.id), 'key-stepup-01', { amount: '1.00' }, () => Promise.resolve('refunded'), { required: true })).toBe('refunded');
  });

  it('requires a key where it must, checks its shape, and sweeps old answers', async () => {
    const m = await shop();
    expect((await refusal(idem.run(scope(m.id), undefined, {}, () => Promise.resolve(1), { required: true }))).details?.[0]?.issue).toBe('required');
    expect(await idem.run(scope(m.id), undefined, {}, () => Promise.resolve(1), { required: false })).toBe(1);
    expect((await refusal(idem.run(scope(m.id), 'short', {}, () => Promise.resolve(1), { required: true }))).details?.[0]?.issue).toBe('malformed');
    await idem.run(scope(m.id), 'key-old-0001', {}, () => Promise.resolve(1), { required: true });
    await db.db.update(apiIdempotency).set({ createdAt: new Date(Date.now() - 48 * 3_600_000) }).where(eq(apiIdempotency.key, 'key-old-0001'));
    expect(await idem.sweep()).toBeGreaterThanOrEqual(1);
  });

  it('fingerprints a body regardless of key order', () => {
    expect(stableJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe(stableJson({ a: null, b: [1, { c: 2, d: 1 }] }));
    expect(stableJson({ a: undefined, b: 1 })).toBe(stableJson({ b: 1 }));
  });
});
