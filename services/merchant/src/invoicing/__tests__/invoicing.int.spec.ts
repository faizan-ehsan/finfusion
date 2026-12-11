import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import {
  checkoutSessions,
  invoiceActivity,
  invoicePayments,
  invoices,
  merchantEvents,
  merchants,
  outbox,
  payments,
} from '../../db/schema.js';
import { CheckoutSettingsService } from '../../acquiring/settings.service.js';
import { CheckoutSessionsService } from '../../acquiring/sessions.service.js';
import { CustomersService } from '../../acquiring/customers.service.js';
import { SandboxClock } from '../../acquiring/sandbox-clock.js';
import { AcquiringService } from '../../acquiring/acquiring.service.js';
import { MerchantOutboxRelay } from '../../events/outbox.relay.js';
import { InvoicesService, REMINDER_COOLDOWN_MS } from '../invoices.service.js';
import { InvoicingJob } from '../../jobs/invoicing.job.js';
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
 * Invoicing against a real Postgres: the CHECKs in `0006_invoicing.sql` are the
 * rules (totals add up, a paid invoice has a paid date, a draft has no number),
 * and every payment here goes through the real acquiring engine — test-mode
 * checkouts for the shape of it, live wallet payments where the bus matters.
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
let invoicesSvc: InvoicesService;
let clock: SandboxClock;
let relay: MerchantOutboxRelay;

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
  const settings = new CheckoutSettingsService(db);
  const customers = new CustomersService(db, new ProfileClient());
  merchantsSvc = new MerchantsService(db, new MerchantAccess(db), moneyClient, new KycClient());
  const sessions = new CheckoutSessionsService(db, moneyClient, settings, metrics);
  acquiring = new AcquiringService(db, moneyClient, new PaymentsClient(), new CardClient(), customers, sessions, clock, metrics);
  invoicesSvc = new InvoicesService(db, moneyClient, customers, sessions, settings, clock);
  relay = new MerchantOutboxRelay(db, metrics);
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close(), notify.close()]);
  await closeMerchantDb();
});

type Shop = typeof merchants.$inferSelect;

async function shop(opts: { live?: boolean; name?: string; vat?: string } = {}): Promise<Shop> {
  const owner = newId();
  const created = await merchantsSvc.create(owner, { displayName: opts.name ?? 'Studio Noor', country: 'PK' });
  const patch = {
    ...(opts.live ? { kybStatus: 'approved' as const, kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() } : {}),
    ...(opts.vat ? { vatNumber: opts.vat } : {}),
  };
  if (Object.keys(patch).length) await db.db.update(merchants).set(patch).where(eq(merchants.id, created.id));
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
}

const actorOf = (m: Shop) => ({ kind: 'user' as const, id: m.ownerUserId });
const ITEMS = [
  { description: 'Brand identity — logo, palette, type', quantity: '1', unitAmount: '400.00', taxRate: '16' },
  { description: 'Design hours', quantity: '2.5', unitAmount: '40.00', taxRate: '16' },
];

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

function tokenOf(url: string | null): string {
  return url!.split('/invoice/')[1];
}

async function outboxFor(topic: string, invoiceId: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic)).orderBy(asc(outbox.createdAt));
  return rows.map((r) => (r.payload as { payload: Record<string, unknown> }).payload).filter((p) => p.invoiceId === invoiceId);
}

async function eventsFor(invoiceId: string) {
  const rows = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, invoiceId));
  return rows.map((r) => r.type).sort();
}

/** Opens the invoice's checkout and pays it, test mode, from the customer's side. */
async function payTest(token: string, amount?: string) {
  const s = await invoicesSvc.openPayment(token, amount ? { amount } : {});
  await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
  return s;
}

/** The same, live: a funded FinFusion customer paying from their wallet. */
async function payLive(token: string, amount?: string) {
  const userId = newId();
  fund(money, userId, 'USD', 10_000_00n);
  const s = await invoicesSvc.openPayment(token, amount ? { amount } : {});
  const out = await acquiring.pay(s.id, { userId, tier: 'tier2', stepUp: true }, { method: 'wallet' });
  return { session: s, payment: out.payment, userId };
}

describe('drafts', () => {
  it('prices lines with tax, finds or creates the customer by email, and records the creation', async () => {
    const m = await shop({ vat: 'NTN 7788990-1' });
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), {
      customer: { email: 'Ayesha@Example.com', name: 'Ayesha Khan' },
      items: ITEMS,
      taxLabel: 'GST',
      notes: 'Thank you for your business.',
    });
    expect(inv).toMatchObject({
      status: 'draft',
      number: null,
      url: null,
      subtotal: '500.00',
      tax: '80.00',
      total: '580.00',
      amountDue: '580.00',
      taxLabel: 'GST',
      merchantTaxId: 'NTN 7788990-1',
      customer: { email: 'Ayesha@Example.com', name: 'Ayesha Khan', finfusionAccount: false },
    });
    expect(inv.items.map((i) => [i.quantity, i.subtotal, i.tax])).toEqual([
      ['1', '400.00', '64.00'],
      ['2.5', '100.00', '16.00'],
    ]);
    expect(inv.timeline.map((t) => t.type)).toEqual(['created']);
    // The same address, differently cased, is the same customer.
    const second = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'ayesha@example.com' }, items: ITEMS });
    expect(second.customer.id).toBe(inv.customer.id);
  });

  it('can be edited and deleted while a draft, and refuses what it cannot bill', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'b@example.com' }, items: ITEMS });
    const edited = await invoicesSvc.update(m, 'test', actorOf(m), inv.id, {
      items: [{ description: 'Retainer', unitAmount: '250.00' }],
      notes: 'Net 14',
      allowPartial: true,
    });
    expect(edited).toMatchObject({ total: '250.00', tax: '0.00', notes: 'Net 14', allowPartial: true });
    expect(edited.items).toHaveLength(1);
    expect(edited.timeline.map((t) => t.type)).toEqual(['created', 'edited']);

    expect((await refusal(invoicesSvc.create(m, 'test', actorOf(m), { items: ITEMS }))).details).toEqual([{ field: 'customer', issue: 'required' }]);
    expect((await refusal(invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'b@example.com' }, items: [{ description: 'x', unitAmount: '0.10' }] }))).details).toEqual([
      { field: 'items', issue: 'below_minimum' },
    ]);
    expect((await refusal(invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'b@example.com' }, items: ITEMS, dueDate: '2020-01-01' }))).details).toEqual([
      { field: 'dueDate', issue: 'past_due_date' },
    ]);
    expect((await refusal(invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'b@example.com' }, items: ITEMS, asset: 'BTC' }))).details).toEqual([
      { field: 'asset', issue: 'unsupported' },
    ]);

    await invoicesSvc.remove(m.id, 'test', inv.id);
    expect((await refusal(invoicesSvc.get(m.id, 'test', inv.id))).code).toBe('not_found');
  });

  it('bills a FinFusion customer by @tag, linked to their account', async () => {
    const m = await shop();
    const userId = profile.add('@zara', 'Zara Ali');
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { tag: '@zara' }, items: ITEMS });
    expect(inv.customer).toMatchObject({ name: 'Zara Ali', finfusionAccount: true });
    const [c] = await db.db.select().from(invoices).where(eq(invoices.id, inv.id));
    expect(c.customerId).toBe(inv.customer.id);
    expect(userId).toBeTruthy();
  });

  it('belongs to its business and its mode', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'c@example.com' }, items: ITEMS });
    const other = await shop({ name: 'Someone Else' });
    expect((await refusal(invoicesSvc.get(other.id, 'test', inv.id))).code).toBe('not_found');
    expect((await refusal(invoicesSvc.get(m.id, 'live', inv.id))).code).toBe('not_found');
  });
});

describe('sending', () => {
  it('numbers invoices in order, issues the link, and in test mode tells nobody', async () => {
    const m = await shop();
    const a = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'd@example.com' }, items: ITEMS });
    const b = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'd@example.com' }, items: ITEMS, send: true });
    const sentA = await invoicesSvc.send(m, 'test', actorOf(m), a.id);
    expect(b).toMatchObject({ status: 'open', number: 'INV-0001' });
    expect(sentA).toMatchObject({ status: 'open', number: 'INV-0002' });
    expect(sentA.url).toMatch(/\/invoice\/[A-Za-z0-9]{24}$/);
    expect(sentA.timeline.at(-1)).toMatchObject({ type: 'sent', detail: { number: 'INV-0002', delivery: 'test_mode' } });
    expect(await eventsFor(a.id)).toEqual(['invoice.sent']);
    expect(await outboxFor(Topics.invoice.sent, a.id)).toEqual([]);
    expect((await refusal(invoicesSvc.send(m, 'test', actorOf(m), a.id))).details).toEqual([{ issue: 'already_sent' }]);
    expect((await refusal(invoicesSvc.update(m, 'test', actorOf(m), a.id, { notes: 'x' }))).details).toEqual([{ issue: 'not_draft' }]);
    // Live numbering is its own sequence.
    const live = await shop({ live: true });
    const l = await invoicesSvc.create(live, 'live', actorOf(live), { customer: { email: 'e@example.com' }, items: ITEMS, send: true });
    expect(l.number).toBe('INV-0001');
  });

  it('in live mode tells the customer — by email without an account, in the app with one', async () => {
    const m = await shop({ live: true });
    const byEmail = await invoicesSvc.create(m, 'live', actorOf(m), { customer: { email: 'f@example.com', name: 'Farah' }, items: ITEMS, send: true });
    const [ev] = await outboxFor(Topics.invoice.sent, byEmail.id);
    expect(ev).toMatchObject({ number: byEmail.number, customerEmail: 'f@example.com', customerUserId: null, amountDue: '580.00', reminder: false });
    expect(ev.invoiceUrl).toBe(byEmail.url);
    expect(await relay.recipients(Topics.invoice.sent, ev)).toEqual([{ email: 'f@example.com', template: 'merchant.invoice_sent' }]);

    const userId = profile.add('@hamza', 'Hamza');
    const inApp = await invoicesSvc.create(m, 'live', actorOf(m), { customer: { tag: '@hamza' }, items: ITEMS, send: true });
    const [ev2] = await outboxFor(Topics.invoice.sent, inApp.id);
    expect(await relay.recipients(Topics.invoice.sent, ev2)).toEqual([{ userId, template: 'merchant.invoice_sent' }]);

    // The shared test database holds other suites' unpublished rows; drain until ours have gone.
    for (let i = 0; i < 40 && !notify.emailed.some((e) => e.email === 'f@example.com'); i++) await relay.drain();
    for (let i = 0; i < 40 && !notify.sent.some((n) => n.userId === userId); i++) await relay.drain();
    expect(notify.emailed.some((e) => e.email === 'f@example.com' && e.templateKey === 'merchant.invoice_sent' && e.vars.invoiceUrl === byEmail.url)).toBe(true);
    expect(notify.sent.some((n) => n.userId === userId && n.templateKey === 'merchant.invoice_sent')).toBe(true);
  });

  it('needs a verified business to send live', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'live', actorOf(m), { customer: { email: 'g@example.com' }, items: ITEMS });
    expect((await refusal(invoicesSvc.send(m, 'live', actorOf(m), inv.id))).code).toBe('kyb_required');
  });
});

describe('paying', () => {
  it('in full through the hosted invoice: the payment is put against it in the same transaction', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'h@example.com' }, items: ITEMS, send: true });
    const token = tokenOf(inv.url);
    const page = await invoicesSvc.publicView(token);
    expect(page).toMatchObject({ number: inv.number, status: 'open', payable: true, amountDue: '580.00', merchant: { name: 'Studio Noor' }, billTo: { email: 'h@example.com' } });
    expect(page.pdfUrl).toMatch(new RegExp(`/api/v1/checkout/invoices/${token}/pdf$`));
    await invoicesSvc.publicView(token);

    const s = await payTest(token);
    const [session] = await db.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, s.id));
    expect(session).toMatchObject({ source: 'invoice', sourceRef: inv.id, orderReference: inv.number });

    const after = await invoicesSvc.get(m.id, 'test', inv.id);
    expect(after).toMatchObject({ status: 'paid', amountPaid: '580.00', amountDue: '0.00', overpaid: null });
    expect(after.paidAt).not.toBeNull();
    expect(after.payments).toHaveLength(1);
    expect(after.payments[0]).toMatchObject({ kind: 'finfusion', amount: '580.00', method: 'finfusion' });
    expect(after.timeline.map((t) => t.type)).toEqual(['created', 'sent', 'viewed', 'paid']);
    const [p] = await db.db.select().from(payments).where(eq(payments.id, after.payments[0].paymentId!));
    expect(p).toMatchObject({ invoiceId: inv.id, source: 'invoice' });
    expect(await eventsFor(inv.id)).toEqual(['invoice.paid', 'invoice.payment_succeeded', 'invoice.sent']);

    expect((await invoicesSvc.publicView(token)).payable).toBe(false);
    expect((await refusal(invoicesSvc.openPayment(token, {}))).details).toEqual([{ issue: 'already_paid' }]);
  });

  it('in parts where the business allows it, never more than owed, and live payments reach the team', async () => {
    const m = await shop({ live: true });
    const inv = await invoicesSvc.create(m, 'live', actorOf(m), { customer: { email: 'i@example.com' }, items: ITEMS, allowPartial: true, send: true });
    const token = tokenOf(inv.url);
    expect((await refusal(invoicesSvc.openPayment(token, { amount: '600.00' }))).details).toEqual([{ field: 'amount', issue: 'more_than_due' }]);
    expect((await refusal(invoicesSvc.openPayment(token, { amount: '0.25' }))).details).toEqual([{ field: 'amount', issue: 'below_minimum' }]);

    const first = await payLive(token, '200.00');
    expect(first.payment.status).toBe('succeeded');
    const mid = await invoicesSvc.get(m.id, 'live', inv.id);
    expect(mid).toMatchObject({ status: 'partially_paid', amountPaid: '200.00', amountDue: '380.00' });
    const [partial] = await outboxFor(Topics.invoice.paid, inv.id);
    expect(partial).toMatchObject({ amount: '200.00', amountDue: '380.00', status: 'partially_paid', ownerUserId: m.ownerUserId, total: '580.00' });
    const team = await relay.recipients(Topics.invoice.paid, partial);
    expect(team).toEqual([{ userId: m.ownerUserId, template: 'merchant.invoice_partially_paid' }]);

    await payLive(token);
    const done = await invoicesSvc.get(m.id, 'live', inv.id);
    expect(done).toMatchObject({ status: 'paid', amountPaid: '580.00', amountDue: '0.00' });
    const paidEvents = await outboxFor(Topics.invoice.paid, inv.id);
    expect(paidEvents.map((e) => e.status)).toEqual(['partially_paid', 'paid']);
    expect(await relay.recipients(Topics.invoice.paid, paidEvents[1])).toEqual([{ userId: m.ownerUserId, template: 'merchant.invoice_paid' }]);
  });

  it('must be paid in full where the business has not allowed parts', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'j@example.com' }, items: ITEMS, send: true });
    expect((await refusal(invoicesSvc.openPayment(tokenOf(inv.url), { amount: '100.00' }))).details).toEqual([{ field: 'amount', issue: 'partial_not_allowed' }]);
  });

  it('counts a payment that raced another one, and reports the overpayment to refund', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'k@example.com' }, items: ITEMS, send: true });
    const token = tokenOf(inv.url);
    const a = await invoicesSvc.openPayment(token, {});
    const b = await invoicesSvc.openPayment(token, {});
    await acquiring.testPay(a.id, { method: 'wallet', outcome: 'succeed' });
    await acquiring.testPay(b.id, { method: 'wallet', outcome: 'succeed' });
    const after = await invoicesSvc.get(m.id, 'test', inv.id);
    expect(after).toMatchObject({ status: 'paid', amountPaid: '1160.00', amountDue: '0.00', overpaid: '580.00' });
    expect(after.payments).toHaveLength(2);
  });
});

describe('money received another way', () => {
  it('is recorded against the invoice, can be taken back, and a FinFusion payment cannot', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'l@example.com' }, items: ITEMS, send: true });
    const cash = await invoicesSvc.recordManualPayment(m, 'test', actorOf(m), inv.id, { amount: '80.00', method: 'cash', reference: 'Receipt 12' });
    expect(cash).toMatchObject({ status: 'partially_paid', amountPaid: '80.00', amountDue: '500.00' });
    expect(cash.payments[0]).toMatchObject({ kind: 'manual', method: 'cash', reference: 'Receipt 12' });
    expect((await refusal(invoicesSvc.recordManualPayment(m, 'test', actorOf(m), inv.id, { amount: '501.00' }))).details).toEqual([
      { field: 'amount', issue: 'more_than_due' },
    ]);
    expect((await refusal(invoicesSvc.recordManualPayment(m, 'test', actorOf(m), inv.id, { amount: '1.00', method: 'barter' }))).details).toEqual([
      { field: 'method', issue: 'malformed' },
    ]);

    const undone = await invoicesSvc.removeManualPayment(m, 'test', actorOf(m), inv.id, cash.payments[0].id);
    expect(undone).toMatchObject({ status: 'open', amountPaid: '0.00', payments: [] });

    await payTest(tokenOf(inv.url), undefined);
    const paid = await invoicesSvc.get(m.id, 'test', inv.id);
    expect((await refusal(invoicesSvc.removeManualPayment(m, 'test', actorOf(m), inv.id, paid.payments[0].id))).details).toEqual([{ issue: 'not_manual' }]);
    const bank = await shop();
    const inv2 = await invoicesSvc.create(bank, 'test', actorOf(bank), { customer: { email: 'm@example.com' }, items: ITEMS, send: true });
    const full = await invoicesSvc.recordManualPayment(bank, 'test', actorOf(bank), inv2.id, { amount: '580.00', method: 'bank_transfer' });
    expect(full.status).toBe('paid');
    expect(await eventsFor(inv2.id)).toEqual(['invoice.paid', 'invoice.payment_succeeded', 'invoice.sent']);
  });
});

describe('voiding', () => {
  it('voids an unpaid invoice and stops a checkout already open for it', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'n@example.com' }, items: ITEMS, send: true });
    const token = tokenOf(inv.url);
    const open = await invoicesSvc.openPayment(token, {});
    const voided = await invoicesSvc.void(m, 'test', actorOf(m), inv.id, 'Issued twice');
    expect(voided).toMatchObject({ status: 'void', voidReason: 'Issued twice' });
    const [s] = await db.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, open.id));
    expect(s.status).toBe('expired');
    expect((await invoicesSvc.publicView(token)).payable).toBe(false);
    expect((await refusal(invoicesSvc.openPayment(token, {}))).details).toEqual([{ issue: 'not_payable' }]);
    expect(await eventsFor(inv.id)).toEqual(['invoice.sent', 'invoice.voided']);
    expect((await invoicesSvc.void(m, 'test', actorOf(m), inv.id)).status).toBe('void');
  });

  it('refuses to void a draft, or an invoice with money paid against it', async () => {
    const m = await shop();
    const draft = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'o@example.com' }, items: ITEMS });
    expect((await refusal(invoicesSvc.void(m, 'test', actorOf(m), draft.id))).details).toEqual([{ issue: 'is_draft' }]);
    const sent = await invoicesSvc.send(m, 'test', actorOf(m), draft.id);
    await invoicesSvc.recordManualPayment(m, 'test', actorOf(m), sent.id, { amount: '10.00' });
    expect((await refusal(invoicesSvc.void(m, 'test', actorOf(m), sent.id))).details).toEqual([{ issue: 'has_payments' }]);
  });
});

describe('the clock', () => {
  it('marks an invoice overdue once, and sends each scheduled reminder once — the latest if several came due', async () => {
    const m = await shop({ live: true });
    const inv = await invoicesSvc.create(m, 'live', actorOf(m), { customer: { email: 'p@example.com' }, items: ITEMS, dueInDays: 1, send: true });
    const day = clock.dayLengthSeconds * 1000;
    const due = new Date(inv.dueAt).getTime();
    expect(new Date(inv.nextReminderAt!).getTime()).toBe(due); // three days before was already past when it was sent

    await invoicesSvc.runSchedule(new Date(due - 1));
    expect((await invoicesSvc.get(m.id, 'live', inv.id)).remindersSent).toBe(0);

    const atDue = await invoicesSvc.runSchedule(new Date(due + 1));
    expect(atDue.reminders).toBeGreaterThanOrEqual(1);
    let view = await invoicesSvc.get(m.id, 'live', inv.id);
    // `overdue` on the view is measured against the real clock, which this test
    // runs ahead of; the row's marker is what the schedule set.
    expect(view.remindersSent).toBe(1);
    expect(view.timeline.filter((t) => t.type === 'overdue')).toHaveLength(1);
    const [row] = await db.db.select().from(invoices).where(eq(invoices.id, inv.id));
    expect(row.overdueAt).not.toBeNull();

    // The job was down through both later offsets: one reminder, not two.
    await invoicesSvc.runSchedule(new Date(due + 8 * day));
    await invoicesSvc.runSchedule(new Date(due + 8 * day));
    view = await invoicesSvc.get(m.id, 'live', inv.id);
    const sent = view.timeline.filter((t) => t.type === 'reminder_sent');
    expect(sent.map((t) => t.detail.offsetDays)).toEqual([0, 7]);
    expect(view).toMatchObject({ remindersSent: 3, nextReminderAt: null });
    const announced = await outboxFor(Topics.invoice.sent, inv.id);
    expect(announced.map((a) => a.reminder)).toEqual([false, true, true]);
    expect(await relay.recipients(Topics.invoice.sent, announced[1])).toEqual([{ email: 'p@example.com', template: 'merchant.invoice_reminder' }]);
    expect((await eventsFor(inv.id)).filter((t) => t === 'invoice.overdue')).toHaveLength(1);
  });

  it('lets a person remind now, but not twice in ten minutes, and only while something is owed', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'q@example.com' }, items: ITEMS, send: true });
    const reminded = await invoicesSvc.remind(m, 'test', actorOf(m), inv.id);
    expect(reminded.timeline.at(-1)).toMatchObject({ type: 'reminder_sent', detail: { automatic: false, delivered: false } });
    expect((await refusal(invoicesSvc.remind(m, 'test', actorOf(m), inv.id))).code).toBe('rate_limited');
    await db.db.update(invoices).set({ lastReminderAt: new Date(Date.now() - REMINDER_COOLDOWN_MS - 1) }).where(eq(invoices.id, inv.id));
    await invoicesSvc.remind(m, 'test', actorOf(m), inv.id);
    await invoicesSvc.recordManualPayment(m, 'test', actorOf(m), inv.id, { amount: '580.00' });
    expect((await refusal(invoicesSvc.remind(m, 'test', actorOf(m), inv.id))).details).toEqual([{ issue: 'not_owed' }]);
  });

  it('runs on its job under the leader lock', async () => {
    const job = new InvoicingJob(db, invoicesSvc);
    await (job as unknown as { tick: () => Promise<void> }).tick();
    job.onModuleInit();
    job.onModuleDestroy();
  });
});

describe('templates', () => {
  it('prefill an invoice, which may override them, and are named uniquely', async () => {
    const m = await shop();
    const t = await invoicesSvc.createTemplate(m, actorOf(m), {
      name: 'Monthly retainer',
      items: [{ description: 'Retainer', unitAmount: '300.00', taxRate: '16' }],
      notes: 'Paid monthly in advance.',
      dueInDays: 7,
      allowPartial: true,
    });
    expect(t).toMatchObject({ name: 'Monthly retainer', asset: 'USD', dueInDays: 7, allowPartial: true });
    expect((await refusal(invoicesSvc.createTemplate(m, actorOf(m), { name: 'monthly RETAINER' }))).code).toBe('conflict');
    expect((await refusal(invoicesSvc.createTemplate(m, actorOf(m), { name: 'Bad', items: [{ description: 'x', unitAmount: 'abc' }] }))).code).toBe('validation_error');

    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'r@example.com' }, templateId: t.id });
    expect(inv).toMatchObject({ total: '348.00', notes: 'Paid monthly in advance.', allowPartial: true, templateId: t.id });
    const due = new Date(inv.dueAt).getTime() - new Date(inv.createdAt).getTime();
    expect(Math.abs(due - 7 * clock.dayLengthSeconds * 1000)).toBeLessThan(5_000);
    const overridden = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'r@example.com' }, templateId: t.id, notes: 'Special terms', allowPartial: false });
    expect(overridden).toMatchObject({ notes: 'Special terms', allowPartial: false });

    const changed = await invoicesSvc.updateTemplate(m, t.id, { name: 'Retainer (2026)', dueInDays: null });
    expect(changed).toMatchObject({ name: 'Retainer (2026)', dueInDays: null });
    expect(await invoicesSvc.listTemplates(m.id)).toHaveLength(1);
    expect((await invoicesSvc.getTemplate(m.id, t.id)).name).toBe('Retainer (2026)');
    await invoicesSvc.deleteTemplate(m.id, t.id);
    expect(await invoicesSvc.listTemplates(m.id)).toEqual([]);
    // The invoice made from it is untouched.
    expect((await invoicesSvc.get(m.id, 'test', inv.id)).total).toBe('348.00');
  });
});

describe('reading', () => {
  it('lists, filters and searches, and totals what is outstanding and overdue', async () => {
    const m = await shop();
    const a = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 's@example.com', name: 'Sana' }, items: ITEMS, send: true });
    const b = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 't@example.com', name: 'Taimur' }, items: ITEMS, dueInDays: 1, send: true });
    await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 't@example.com' }, items: ITEMS });
    await db.db.update(invoices).set({ dueAt: new Date(Date.now() - 1000) }).where(eq(invoices.id, b.id));
    await invoicesSvc.recordManualPayment(m, 'test', actorOf(m), a.id, { amount: '80.00' });

    expect((await invoicesSvc.list(m.id, 'test', {})).data).toHaveLength(3);
    expect((await invoicesSvc.list(m.id, 'test', { status: 'draft' })).data).toHaveLength(1);
    expect((await invoicesSvc.list(m.id, 'test', { status: 'overdue' })).data.map((i) => i.id)).toEqual([b.id]);
    expect((await invoicesSvc.list(m.id, 'test', { status: 'outstanding' })).data).toHaveLength(2);
    expect((await invoicesSvc.list(m.id, 'test', { search: 'sana' })).data.map((i) => i.id)).toEqual([a.id]);
    expect((await invoicesSvc.list(m.id, 'test', { search: b.number! })).data.map((i) => i.id)).toEqual([b.id]);
    expect((await refusal(invoicesSvc.list(m.id, 'test', { status: 'late' }))).code).toBe('validation_error');
    const page = await invoicesSvc.list(m.id, 'test', { limit: '2' });
    const next = await invoicesSvc.list(m.id, 'test', { limit: '2', cursor: page.meta.nextCursor! });
    expect([...page.data, ...next.data].map((i) => i.id)).toHaveLength(3);

    const summary = await invoicesSvc.summary(m.id, 'test');
    expect(summary.data).toEqual([
      {
        asset: 'USD',
        outstanding: { count: 2, amount: '1080.00' },
        overdue: { count: 1, amount: '580.00' },
        paidLast30Days: '80.00',
        drafts: 1,
      },
    ]);
  });

  it('renders the PDF, across pages for a long invoice, for the business and for the link', async () => {
    const m = await shop({ vat: 'NTN 1' });
    const many = Array.from({ length: 60 }, (_, i) => ({ description: `Line ${i + 1}: consulting on the thing that needed consulting on`, unitAmount: '10.00', taxRate: '5' }));
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'u@example.com', name: 'Usman' }, items: many, notes: 'Thanks!', footer: 'Studio Noor, Lahore', send: true });
    const out = await invoicesSvc.pdf(m, 'test', inv.id);
    const text = out.body.toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain(`(${inv.number})`);
    expect(text).toMatch(/\/Count [2-9]/);
    expect(text).toContain('Page 1 of');
    expect(text).toContain('(Line 60: consulting');
    expect(out.filename).toBe(`${inv.number}.pdf`);
    const pub = await invoicesSvc.publicPdf(tokenOf(inv.url));
    expect(pub.body.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect((await refusal(invoicesSvc.publicView('not-a-token'))).code).toBe('not_found');
  });

  it('keeps every timeline entry with the actor who caused it', async () => {
    const m = await shop();
    const inv = await invoicesSvc.create(m, 'test', actorOf(m), { customer: { email: 'v@example.com' }, items: ITEMS, send: true });
    const rows = await db.db.select().from(invoiceActivity).where(and(eq(invoiceActivity.invoiceId, inv.id), eq(invoiceActivity.type, 'sent')));
    expect(rows[0]).toMatchObject({ actorKind: 'user', actorId: m.ownerUserId });
    const ip = await db.db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, inv.id));
    expect(ip).toEqual([]);
  });
});
