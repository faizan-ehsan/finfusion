import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics, buildEvent, validateEvent } from '@finfusion/events';
import { coa } from '@finfusion/ledger-kit';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import { disputeItems, disputes, merchantDebts, merchantEvents, merchants, outbox, payments } from '../../db/schema.js';
import { CheckoutSettingsService } from '../../acquiring/settings.service.js';
import { CheckoutSessionsService } from '../../acquiring/sessions.service.js';
import { CustomersService } from '../../acquiring/customers.service.js';
import { SandboxClock } from '../../acquiring/sandbox-clock.js';
import { AcquiringService } from '../../acquiring/acquiring.service.js';
import { RefundsService } from '../../acquiring/refunds.service.js';
import { SettlementService } from '../../settlement/settlement.service.js';
import { WithdrawalsService } from '../../settlement/withdrawals.service.js';
import { MerchantOutboxRelay } from '../../events/outbox.relay.js';
import { S3Client } from '../../storage/s3.client.js';
import { DisputesService, MAX_FILE_BYTES, type UploadedFile } from '../disputes.service.js';
import type { DisputeRow } from '../views.js';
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
  startFakeS3,
  type FakeCard,
  type FakeKyc,
  type FakeMoney,
  type FakePayments,
  type FakeProfile,
  type FakeS3,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

/**
 * Disputes end to end (P6.8): both ways in (a customer, a card chargeback),
 * the freeze, the thread with evidence in object storage, the deadline, and
 * the three endings — each against posting schemes §3f's numbers, to the cent,
 * on a ledger that refuses a negative liability like the real one.
 */

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let pay: FakePayments;
let card: FakeCard;
let s3: FakeS3;
let merchantsSvc: MerchantsService;
let sessions: CheckoutSessionsService;
let acquiring: AcquiringService;
let refunds: RefundsService;
let settlement: SettlementService;
let withdrawals: WithdrawalsService;
let svc: DisputesService;
let relay: MerchantOutboxRelay;
let clock: SandboxClock;

beforeAll(async () => {
  [money, kyc, profile, pay, card, s3] = await Promise.all([
    startFakeMoney(),
    startFakeKyc(),
    startFakeProfile(),
    startFakePayments(),
    startFakeCard(),
    startFakeS3(),
  ]);
  card.threeDsFloor.minor = 1_000_000_00n;
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.PAYMENTS_SERVICE_URL = pay.url;
  process.env.CARD_SERVICE_URL = card.url;
  process.env.S3_ENDPOINT = s3.url;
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
  settlement = new SettlementService(db, moneyClient, clock, metrics);
  withdrawals = new WithdrawalsService(db, moneyClient, new PaymentsClient(), metrics);
  svc =new DisputesService(db, moneyClient, new CardClient(), new PaymentsClient(), clock, new S3Client(), metrics);
  relay = new MerchantOutboxRelay(db);
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close(), s3.close()]);
  await closeMerchantDb();
});

type Shop = typeof merchants.$inferSelect;
type Paid = typeof payments.$inferSelect & { customer: string };

async function shop(opts: { live?: boolean } = {}): Promise<Shop> {
  const created = await merchantsSvc.create(newId(), { displayName: 'Dispute & Co', country: 'PK' });
  if (opts.live !== false) {
    await db.db
      .update(merchants)
      .set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() })
      .where(eq(merchants.id, created.id));
  }
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return row;
}

async function paid(m: Shop, method: 'wallet' | 'card', amount = '100.00', mode: 'live' | 'test' = 'live'): Promise<Paid> {
  const s = await sessions.create(m, mode, { amount, asset: 'USD' }, { source: 'api', createdBy: { kind: 'system', id: null } });
  const customer = newId();
  if (mode === 'test') {
    await acquiring.testPay(s.id, { method, outcome: 'succeed' });
  } else {
    fund(money, customer, 'USD', 1_000_00n);
    const c = { userId: customer, tier: 'tier1', stepUp: false };
    if (method === 'wallet') await acquiring.pay(s.id, c, { method });
    else await acquiring.pay(s.id, c, { method, cardId: card.add(customer).cardId });
  }
  const [p] = await db.db.select().from(payments).where(eq(payments.sessionId, s.id));
  expect(p.status).toBe('succeeded');
  return { ...p, customer: p.userId ?? customer };
}

/** Settles these payments now, as T+2 would. */
async function settle(m: Shop, ids: string[]) {
  const ms = 2 * clock.dayLengthSeconds * 1000;
  await db.db
    .update(payments)
    .set({ settleAfter: sql`${payments.settleAfter} - make_interval(secs => ${ms / 1000})` })
    .where(inArray(payments.id, ids));
  await settlement.runDue(new Date(), { merchantIds: [m.id] });
  const rows = await db.db.select().from(payments).where(inArray(payments.id, ids));
  for (const r of rows) expect(r.settledAt).not.toBeNull();
}

const acct = (m: Shop, bucket: 'PENDING_SETTLEMENT' | 'SETTLED' | 'RESERVE' | 'DISPUTED') => balanceOf(money, coa.merchant(m.id, 'USD', bucket).code);
const wallet = (userId: string) => balanceOf(money, coa.user(userId, 'USD', 'AVAILABLE').code);
const setSettled = (m: Shop, minor: bigint) => money.balances.set(coa.merchant(m.id, 'USD', 'SETTLED').code, minor);

async function row(id: string): Promise<DisputeRow> {
  return (await db.db.select().from(disputes).where(eq(disputes.id, id)))[0];
}

async function paymentRow(id: string) {
  return (await db.db.select().from(payments).where(eq(payments.id, id)))[0];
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

const issue = (e: DomainError) => e.details?.[0]?.issue;

async function openByCustomer(p: Paid, amount?: string) {
  return svc.openByCustomer(p.customer, p.id, { reasonCode: 'not_received', reason: 'The parcel never arrived.', ...(amount ? { amount } : {}) });
}

async function debtsOf(m: Shop) {
  return db.db.select().from(merchantDebts).where(eq(merchantDebts.merchantId, m.id)).orderBy(asc(merchantDebts.kind));
}

async function envelopes(topic: string, disputeId: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic)).orderBy(asc(outbox.createdAt));
  return rows.map((r) => r.payload as { payload: Record<string, unknown> }).filter((e) => e.payload.disputeId === disputeId);
}

const pdf = (text = 'proof of delivery'): UploadedFile => {
  const buffer = Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`, 'latin1');
  return { originalname: 'Proof of delivery (signed).pdf', mimetype: 'application/pdf', size: buffer.length, buffer };
};

const merchantActor = (m: Shop) => ({ party: 'merchant' as const, id: m.ownerUserId });

describe('a customer disputes a payment that has not settled yet', () => {
  it('freezes it from the payment’s own reserve and pending, and posts S26', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'RESERVE')]).toEqual([88_50n, 10_00n]);

    const view = await openByCustomer(p);
    expect(view).toMatchObject({ state: 'open', source: 'customer', amount: '100.00', active: true, repaid: '0.00' });
    // The customer is not shown the business's buckets.
    expect(view).not.toHaveProperty('money');
    expect(view.actions).toEqual(['respond', 'upload', 'withdraw']);

    const d = await row(view.id);
    expect(d).toMatchObject({
      moneyState: 'frozen',
      feeBackMinor: '150',
      frozenReserveMinor: '1000',
      frozenPendingMinor: '8850',
      frozenSettledMinor: '0',
      unfrozenMinor: '0',
    });
    expect(d.freezeEntryId).not.toBeNull();
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'RESERVE'), acct(m, 'DISPUTED')]).toEqual([0n, 0n, 98_50n]);
    const after = await paymentRow(p.id);
    expect([after.reserveRemainingMinor, after.pendingRemainingMinor, after.feeRemainingMinor]).toEqual(['0', '0', '150']);

    // The thread opens with the state and the customer's words, in order.
    const thread = await db.db.select().from(disputeItems).where(eq(disputeItems.disputeId, d.id)).orderBy(asc(disputeItems.seq));
    expect(thread.map((i) => [i.party, i.kind, i.stateTo ?? i.body])).toEqual([
      ['customer', 'state', 'open'],
      ['customer', 'message', 'The parcel never arrived.'],
    ]);

    // The integration hears of it, and so does the bus — in contract.
    const events = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, d.id));
    expect(events.map((e) => e.type)).toEqual(['dispute.opened']);
    const [env] = await envelopes(Topics.dispute.opened, d.id);
    expect(validateEvent(Topics.dispute.opened, env)).toEqual({ ok: true });
    expect(env.payload).toMatchObject({ amount: '100.00', frozen: '98.50', source: 'customer', merchantName: 'Dispute & Co' });
  });

  it('refuses a refund while it is disputed, a second dispute, and anything but the customer’s own payment', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await openByCustomer(p, '40.00');

    const e = await refusal(refunds.create(m, 'live', { paymentId: p.id }, { kind: 'user', id: m.ownerUserId, stepUp: true }));
    expect(issue(e)).toBe('payment_disputed');
    expect(issue(await refusal(openByCustomer(p)))).toBe('already_disputed');
    await expect(svc.openByCustomer(newId(), p.id, { reasonCode: 'not_received', reason: 'Not mine at all.' })).rejects.toThrow(/not found/i);
    expect(issue(await refusal(svc.openByCustomer(p.customer, p.id, { reasonCode: 'because', reason: 'Not a reason code.' })))).toBe('malformed');
  });

  it('refuses more than can be disputed, and a payment past the dispute window', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    expect(issue(await refusal(openByCustomer(p, '100.01')))).toBe('exceeds_disputable');

    const old = await paid(m, 'wallet');
    await db.db
      .update(payments)
      .set({ succeededAt: new Date(Date.now() - 121 * clock.dayLengthSeconds * 1000) })
      .where(eq(payments.id, old.id));
    expect(issue(await refusal(openByCustomer(old)))).toBe('dispute_window_closed');
  });

  it('cannot return more than was paid even past the service — the database refuses it (migration 0010)', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await db.db.update(payments).set({ refundedMinor: '6000' }).where(eq(payments.id, p.id));
    // 60.00 refunded + 40.01 lost in a dispute > the 100.00 paid.
    await expect(db.db.update(payments).set({ disputedMinor: '4001' }).where(eq(payments.id, p.id))).rejects.toThrow(
      /payments_returns_within_amount/,
    );
    await db.db.update(payments).set({ disputedMinor: '4000' }).where(eq(payments.id, p.id));
  });
});

describe('the thread: messages, evidence, review', () => {
  it('moves to evidence on the business’s first reply, keeps files in object storage, and closes the business’s side on submit', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const { id } = await openByCustomer(p);

    let d = await svc.addMessage(await row(id), merchantActor(m), 'We delivered on the 5th; the courier has a signature.');
    expect(d.state).toBe('evidence');
    d = await svc.addFile(d, merchantActor(m), pdf(), 'Courier receipt');
    d = await svc.addMessage(d, { party: 'customer', id: p.customer }, 'That signature is not mine.');

    const view = await svc.forMerchant(d);
    expect(view.thread.map((i) => [i.party, i.kind])).toEqual([
      ['customer', 'state'],
      ['customer', 'message'],
      ['merchant', 'message'],
      ['merchant', 'state'],
      ['merchant', 'file'],
      ['customer', 'message'],
    ]);
    const fileItem = view.thread.find((i) => i.kind === 'file')!;
    expect(fileItem.file).toEqual({ name: 'Proof of delivery _signed_.pdf', contentType: 'application/pdf', size: pdf().size });
    expect(fileItem.body).toBe('Courier receipt');
    expect(s3.objects.size).toBeGreaterThan(0);
    expect(s3.unsigned).toBe(0);

    // Either side, and the reviewer, can read it back exactly.
    const back = await svc.file(d, fileItem.id);
    expect(back).toMatchObject({ filename: 'Proof of delivery _signed_.pdf', contentType: 'application/pdf' });
    expect(back.body.equals(pdf().buffer)).toBe(true);

    // The bus heard each contribution once, in contract.
    const updates = await envelopes(Topics.dispute.updated, id);
    expect(updates.map((e) => [e.payload.actor, e.payload.change])).toEqual([
      ['merchant', 'state'],
      ['merchant', 'evidence'],
      ['customer', 'message'],
    ]);
    for (const e of updates) expect(validateEvent(Topics.dispute.updated, e)).toEqual({ ok: true });

    d = await svc.submit(d, m.ownerUserId);
    expect(d.state).toBe('review');
    expect(d.submittedAt).not.toBeNull();
    expect(issue(await refusal(svc.addMessage(d, merchantActor(m), 'One more thing')))).toBe('submitted');
    // The customer may still answer what the business submitted.
    d = await svc.addMessage(d, { party: 'customer', id: p.customer }, 'I would like to add the courier’s own email.');
    expect((await svc.forMerchant(d)).actions).toEqual(['accept']);
  });

  it('refuses files that are not what they claim, too large, or missing — and submitting nothing', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const d = await row((await openByCustomer(p)).id);
    const fake = { ...pdf(), buffer: Buffer.from('<html><script>alert(1)</script></html>') };
    expect(issue(await refusal(svc.addFile(d, merchantActor(m), fake, null)))).toBe('unsupported_type');
    const exe = { originalname: 'x.exe', mimetype: 'application/x-msdownload', size: 10, buffer: Buffer.from('MZ........') };
    expect(issue(await refusal(svc.addFile(d, merchantActor(m), exe, null)))).toBe('unsupported_type');
    const big = { ...pdf(), size: MAX_FILE_BYTES + 1 };
    expect(issue(await refusal(svc.addFile(d, merchantActor(m), big, null)))).toBe('too_large');
    expect(issue(await refusal(svc.addFile(d, merchantActor(m), undefined, null)))).toBe('required');
    expect(issue(await refusal(svc.addMessage(d, merchantActor(m), '   ')))).toBe('malformed');
    expect(issue(await refusal(svc.submit(d, m.ownerUserId)))).toBe('no_evidence');
  });

  it('keeps an evidence upload that object storage refused out of the thread', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const d = await row((await openByCustomer(p)).id);
    s3.down.count = 1;
    await expect(svc.addFile(d, merchantActor(m), pdf(), null)).rejects.toThrow(/S3 PUT/);
    const files = await db.db.select().from(disputeItems).where(and(eq(disputeItems.disputeId, d.id), eq(disputeItems.kind, 'file')));
    expect(files).toHaveLength(0);
    expect((await row(d.id)).state).toBe('open');
  });
});

describe('lost: S28 repays the customer in full, then the 15.00 fee', () => {
  it('repays from the freeze and the fee income, tells payments for the feed, and owes the fee it could not take', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    expect(wallet(p.customer)).toBe(900_00n);
    const { id } = await openByCustomer(p);

    const d = await svc.decide(await row(id), 'lost', newId(), 'No proof of delivery was provided.');
    expect(d).toMatchObject({ state: 'lost', decidedBy: 'platform', moneyState: 'done', customerSide: 'done', disputeFeeMinor: '1500', feePaidMinor: '0' });
    expect(d.lossEntryId).not.toBeNull();
    expect(d.feeEntryId).toBeNull();
    expect(wallet(p.customer)).toBe(1_000_00n);
    expect(acct(m, 'DISPUTED')).toBe(0n);
    // Payments listed it in the customer's feed, keyed by the dispute.
    expect(pay.refunds.get(id)).toMatchObject({ paymentId: p.id, amountMinor: '10000', entryId: d.lossEntryId });
    // Nothing available, so the whole fee is owed — repaid by the next settlements.
    expect((await debtsOf(m)).map((x) => [x.kind, x.amountMinor])).toEqual([['dispute_fee', '1500']]);

    // The payment is spent: nothing left to refund or dispute.
    const after = await paymentRow(p.id);
    expect([after.disputedMinor, after.feeRemainingMinor]).toEqual(['10000', '0']);
    expect(issue(await refusal(refunds.create(m, 'live', { paymentId: p.id }, { kind: 'user', id: m.ownerUserId, stepUp: true })))).toBe('fully_refunded');

    const [env] = await envelopes(Topics.dispute.resolved, id);
    expect(validateEvent(Topics.dispute.resolved, env)).toEqual({ ok: true });
    expect(env.payload).toMatchObject({ outcome: 'lost', repaid: '100.00', disputeFee: '15.00', shortfall: '0.00', method: 'wallet' });
    const told = await relay.recipients(Topics.dispute.resolved, env.payload);
    expect(told).toContainEqual({ userId: m.ownerUserId, template: 'merchant.dispute_lost' });
    expect(told).toContainEqual({ userId: p.customer, template: 'merchant.dispute_refunded_customer' });
  });

  it('takes the fee from what is available, and owes only the rest', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const { id } = await openByCustomer(p);
    setSettled(m, 5_00n);
    const d = await svc.accept(await row(id), m.ownerUserId);
    expect(d).toMatchObject({ state: 'lost', decidedBy: 'merchant', feePaidMinor: '500' });
    expect(d.feeEntryId).not.toBeNull();
    expect(acct(m, 'SETTLED')).toBe(0n);
    expect((await debtsOf(m)).map((x) => [x.kind, x.amountMinor])).toEqual([['dispute_fee', '1000']]);
  });

  it('pays the customer from platform losses where the freeze fell short, and records the shortfall as owed', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await settle(m, [p.id]);
    expect([acct(m, 'SETTLED'), acct(m, 'RESERVE')]).toEqual([88_50n, 10_00n]);
    // Most of it was withdrawn meanwhile.
    setSettled(m, 20_00n);

    const { id } = await openByCustomer(p);
    expect(await row(id)).toMatchObject({ frozenReserveMinor: '1000', frozenSettledMinor: '2000', unfrozenMinor: '6850', feeBackMinor: '150' });
    const d = await svc.decide(await row(id), 'lost', newId(), null);
    expect(d.moneyState).toBe('done');
    expect(wallet(p.customer)).toBe(1_000_00n);
    const loss = money.received.find((e) => e.type === 'merchant_dispute_loss' && e.postings.some((x) => x.account === coa.merchant(m.id, 'USD', 'DISPUTED').code))!;
    expect(loss.postings.find((x) => x.account.includes('LOSSES'))).toMatchObject({ direction: 'DR', amountMinor: '6850' });
    expect((await debtsOf(m)).map((x) => [x.kind, x.amountMinor])).toEqual([
      ['dispute_fee', '1500'],
      ['dispute_loss', '6850'],
    ]);
    const [env] = await envelopes(Topics.dispute.resolved, id);
    expect(env.payload).toMatchObject({ shortfall: '68.50' });
  });

  it('returns a card customer’s money through the network, once', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    const { id } = await openByCustomer(p);
    const d = await svc.decide(await row(id), 'lost', newId(), null);
    expect(d).toMatchObject({ moneyState: 'done', cardLegDone: true, customerSide: 'none' });
    const cb = card.chargebacks.get(d.chargebackId!)!;
    expect(cb).toMatchObject({ initiatedBy: 'acquirer', captureId: p.cardCaptureId, amount: '100.00', reasonCode: 'FF-LOST' });
    // S28 credits the card network's position, which S20 then pays out.
    const loss = money.received.find((e) => e.type === 'merchant_dispute_loss' && e.idempotencyKey.includes(id))!;
    expect(loss.postings.find((x) => x.direction === 'CR')!.account).toBe(coa.settlement('CARD', 'USD').code);
    // The card side tells the customer, in the card's words — not twice.
    const [env] = await envelopes(Topics.dispute.resolved, id);
    expect((await relay.recipients(Topics.dispute.resolved, env.payload)).filter((r) => 'userId' in r && r.userId === p.customer)).toEqual([]);
  });
});

describe('won or withdrawn: S27 returns the freeze where it came from', () => {
  it('§3f: a settled payment frozen from reserve and SETTLED comes back to both', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await settle(m, [p.id]);
    const { id } = await openByCustomer(p);
    expect(await row(id)).toMatchObject({ frozenReserveMinor: '1000', frozenPendingMinor: '0', frozenSettledMinor: '8850', feeBackMinor: '150' });
    expect([acct(m, 'SETTLED'), acct(m, 'RESERVE'), acct(m, 'DISPUTED')]).toEqual([0n, 0n, 98_50n]);

    const d = await svc.decide(await row(id), 'won', newId(), 'Delivery is proven.');
    expect(d).toMatchObject({ state: 'won', moneyState: 'done', releasedReserveMinor: '1000', releasedPendingMinor: '0', releasedSettledMinor: '8850' });
    expect([acct(m, 'SETTLED'), acct(m, 'RESERVE'), acct(m, 'DISPUTED')]).toEqual([88_50n, 10_00n, 0n]);
    expect((await paymentRow(p.id)).reserveRemainingMinor).toBe('1000');
    expect(await debtsOf(m)).toEqual([]);
    const [env] = await envelopes(Topics.dispute.resolved, id);
    expect(env.payload).toMatchObject({ outcome: 'won', repaid: '0.00', disputeFee: '0.00' });
    const told = await relay.recipients(Topics.dispute.resolved, env.payload);
    expect(told).toContainEqual({ userId: m.ownerUserId, template: 'merchant.dispute_won' });
    expect(told).toContainEqual({ userId: p.customer, template: 'merchant.dispute_declined_customer' });
  });

  it('§3f: a partial dispute of 40.00 holds back 0.60 of fee, 4.00 of reserve and 35.40 of SETTLED', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await settle(m, [p.id]);
    const { id } = await openByCustomer(p, '40.00');
    expect(await row(id)).toMatchObject({ feeBackMinor: '60', frozenReserveMinor: '400', frozenSettledMinor: '3540', unfrozenMinor: '0' });
  });

  it('returns pending to SETTLED when the payment settled while it was disputed', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const { id } = await openByCustomer(p);
    await settle(m, [p.id]);
    const d = await svc.decide(await row(id), 'won', newId(), null);
    expect(d).toMatchObject({ releasedReserveMinor: '1000', releasedPendingMinor: '0', releasedSettledMinor: '8850' });
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'SETTLED'), acct(m, 'RESERVE')]).toEqual([0n, 88_50n, 10_00n]);
  });

  it('lets the customer withdraw a dispute they opened', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const { id } = await openByCustomer(p);
    const d = await svc.withdraw(await row(id), p.customer);
    expect(d).toMatchObject({ state: 'withdrawn', decidedBy: 'customer', moneyState: 'done' });
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'RESERVE'), acct(m, 'DISPUTED')]).toEqual([88_50n, 10_00n, 0n]);
    const [env] = await envelopes(Topics.dispute.resolved, id);
    const told = await relay.recipients(Topics.dispute.resolved, env.payload);
    expect(told).toEqual([{ userId: m.ownerUserId, template: 'merchant.dispute_withdrawn' }]);
    expect(issue(await refusal(svc.withdraw(d, p.customer)))).toBe('resolved');
  });
});

describe('a card chargeback from the network', () => {
  const envelopeFor = (m: Shop, p: Paid, cb: { id: string; amount: string; reasonCode: string }, initiatedBy: 'cardholder' | 'acquirer' = 'cardholder') =>
    buildEvent({
      type: Topics.card.chargebackOpened,
      aggregateId: cb.id,
      traceId: cb.id,
      actor: p.customer,
      payload: {
        chargebackId: cb.id,
        captureId: p.cardCaptureId!,
        cardId: newId(),
        userId: p.customer,
        asset: 'USD',
        amount: cb.amount,
        reasonCode: cb.reasonCode,
        reason: 'Merchandise not received',
        entryId: newId(),
        merchantName: 'Dispute & Co',
        cardLast4: '4242',
        networkMerchantId: `ffm-${m.id}`,
        initiatedBy,
      },
    });

  it('opens one dispute however often it is delivered, frozen at once, with the network’s leg done', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    const cb = card.cardholderChargeback(m.id, p.cardCaptureId!, '100.00');
    const first = await svc.intakeChargeback(envelopeFor(m, p, cb));
    expect(first.opened).toBe(true);
    expect(await svc.intakeChargeback(envelopeFor(m, p, cb))).toEqual({ disputeId: first.disputeId, opened: false });
    const d = await row(first.disputeId!);
    expect(d).toMatchObject({ source: 'chargeback', chargebackId: cb.id, cardLegDone: true, moneyState: 'frozen', reasonCode: '13.1', customerUserId: p.customer });
    // Card: 2.9% + 0.30 = 3.20 fee, 10.00 reserve, 86.80 pending.
    expect(d).toMatchObject({ feeBackMinor: '320', frozenReserveMinor: '1000', frozenPendingMinor: '8680' });
    const [env] = await envelopes(Topics.dispute.opened, d.id);
    expect(await relay.recipients(Topics.dispute.opened, env.payload)).toEqual([{ userId: m.ownerUserId, template: 'merchant.chargeback_opened' }]);
    // A chargeback is withdrawn at the issuer, not here.
    expect(issue(await refusal(svc.withdraw(d, p.customer)))).toBe('chargeback');
  });

  it('ignores one the acquirer started — a dispute this service already lost', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    expect(await svc.intakeChargeback(envelopeFor(m, p, { id: newId(), amount: '100.00', reasonCode: 'FF-LOST' }, 'acquirer'))).toEqual({ disputeId: null, opened: false });
  });

  it('won: releases the freeze and reverses the chargeback through the network (S30)', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    const cb = card.cardholderChargeback(m.id, p.cardCaptureId!, '100.00');
    const { disputeId } = await svc.intakeChargeback(envelopeFor(m, p, cb));
    let d = await svc.addMessage(await row(disputeId!), merchantActor(m), 'Signed for on delivery.');
    d = await svc.submit(d, m.ownerUserId);
    d = await svc.decide(d, 'won', newId(), null);
    expect(d).toMatchObject({ state: 'won', moneyState: 'done', cardLegDone: true });
    expect(card.chargebacks.get(cb.id)!.reversed).toBe(true);
    expect([acct(m, 'PENDING_SETTLEMENT'), acct(m, 'RESERVE'), acct(m, 'DISPUTED')]).toEqual([86_80n, 10_00n, 0n]);
    // The cardholder hears from the card side (`card.chargeback_reversed`), not twice.
    const [env] = await envelopes(Topics.dispute.resolved, d.id);
    expect((await relay.recipients(Topics.dispute.resolved, env.payload)).filter((r) => 'userId' in r && r.userId === p.customer)).toEqual([]);
  });

  it('lost: the chargeback stands — S28 to the network’s position, and no second chargeback', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    const cb = card.cardholderChargeback(m.id, p.cardCaptureId!, '100.00');
    const { disputeId } = await svc.intakeChargeback(envelopeFor(m, p, cb));
    const before = card.chargebacks.size;
    const d = await svc.decide(await row(disputeId!), 'lost', newId(), null);
    expect(d).toMatchObject({ state: 'lost', moneyState: 'done', chargebackId: cb.id });
    expect(card.chargebacks.size).toBe(before);
    expect(card.chargebacks.get(cb.id)!.reversed).toBe(false);
  });

  it('takes over a customer’s open dispute on the same payment', async () => {
    const m = await shop();
    const p = await paid(m, 'card');
    const { id } = await openByCustomer(p);
    const cb = card.cardholderChargeback(m.id, p.cardCaptureId!, '100.00');
    expect(await svc.intakeChargeback(envelopeFor(m, p, cb))).toEqual({ disputeId: id, opened: false });
    expect(await row(id)).toMatchObject({ source: 'chargeback', chargebackId: cb.id, cardLegDone: true, state: 'open' });
    // A loss now must not return the money through the network a second time.
    const d = await svc.decide(await row(id), 'lost', newId(), null);
    expect(d.chargebackId).toBe(cb.id);
    expect([...card.chargebacks.values()].filter((c) => c.captureId === p.cardCaptureId)).toHaveLength(1);
  });
});

describe('the clock and the money steps', () => {
  it('decides for the customer at the deadline when the business never answered, and submits one that did', async () => {
    const m = await shop();
    const silent = await paid(m, 'wallet');
    const answered = await paid(m, 'wallet');
    const a = await openByCustomer(silent);
    const b = await openByCustomer(answered);
    await svc.addMessage(await row(b.id), merchantActor(m), 'Here is what happened.');
    await db.db
      .update(disputes)
      .set({ evidenceDueAt: new Date(Date.now() - 1000) })
      .where(inArray(disputes.id, [a.id, b.id]));

    expect(await svc.runDue(new Date(), { merchantIds: [m.id] })).toMatchObject({ expired: 1, submitted: 1 });
    expect(await row(a.id)).toMatchObject({ state: 'lost', decidedBy: 'deadline', moneyState: 'done' });
    expect(await row(b.id)).toMatchObject({ state: 'review' });
    const [env] = (await envelopes(Topics.dispute.updated, b.id)).filter((e) => e.payload.state === 'review');
    expect(await relay.recipients(Topics.dispute.updated, env.payload)).toEqual([
      { userId: m.ownerUserId, template: 'merchant.dispute_under_review' },
      { userId: answered.customer, template: 'merchant.dispute_submitted_customer' },
    ]);
  });

  it('retries a freeze the ledger did not answer, with the same plan and key', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    money.failNext.count = 1;
    money.failNext.status = 503;
    const { id } = await openByCustomer(p);
    expect(await row(id)).toMatchObject({ moneyState: 'freezing', attempts: 1 });
    expect(acct(m, 'DISPUTED')).toBe(0n);
    // Not decidable until the money is held.
    expect(issue(await refusal(svc.decide(await row(id), 'won', newId(), null)))).toBe('freeze_pending');
    await svc.runDue(new Date(Date.now() + 60_000), { merchantIds: [m.id] });
    expect(await row(id)).toMatchObject({ moneyState: 'frozen', attempts: 0 });
    expect(acct(m, 'DISPUTED')).toBe(98_50n);
  });

  it('holds a payment out of settlement, and its planned SETTLED part out of a withdrawal, until the freeze has posted', async () => {
    const m = await shop();
    const settledOne = await paid(m, 'wallet');
    await settle(m, [settledOne.id]);
    const p = await paid(m, 'wallet');
    money.failNext.count = 1;
    money.failNext.status = 503;
    const { id } = await openByCustomer(settledOne);
    expect(await row(id)).toMatchObject({ moneyState: 'freezing', frozenSettledMinor: '8850' });
    // SETTLED still shows 88.50, but all of it is promised to the freeze.
    expect(acct(m, 'SETTLED')).toBe(88_50n);
    const e = await refusal(withdrawals.create(m, { userId: m.ownerUserId, stepUp: true }, { asset: 'USD', amount: '1.00' }));
    expect(issue(e)).toBe('exceeds_withdrawable');

    await svc.runDue(new Date(Date.now() + 60_000), { merchantIds: [m.id] });
    expect((await row(id)).moneyState).toBe('frozen');
    expect(acct(m, 'SETTLED')).toBe(0n);
    expect(p.status).toBe('succeeded');

    // A dispute mid-freeze on an *unsettled* payment keeps it out of the run
    // (a business of its own, so today's run is still to be made).
    const n = await shop();
    const q = await paid(n, 'wallet');
    money.failNext.count = 1;
    const second = await openByCustomer(q);
    expect(await row(second.id)).toMatchObject({ moneyState: 'freezing' });
    await db.db
      .update(payments)
      .set({ settleAfter: sql`${payments.settleAfter} - make_interval(secs => ${2 * clock.dayLengthSeconds})` })
      .where(eq(payments.id, q.id));
    expect(await settlement.runDue(new Date(), { merchantIds: [n.id] })).toMatchObject({ built: 0 });
    expect((await paymentRow(q.id)).settledAt).toBeNull();

    await svc.runDue(new Date(Date.now() + 60_000), { merchantIds: [n.id] });
    expect((await row(second.id)).moneyState).toBe('frozen');
    expect(await settlement.runDue(new Date(), { merchantIds: [n.id] })).toMatchObject({ built: 1 });
    expect((await paymentRow(q.id)).settledAt).not.toBeNull();
  });

  it('re-plans a freeze the ledger refused because SETTLED moved, recording the difference as unfrozen', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    await settle(m, [p.id]);
    money.failNext.count = 1;
    money.failNext.status = 503;
    const { id } = await openByCustomer(p);
    expect(await row(id)).toMatchObject({ moneyState: 'freezing', frozenSettledMinor: '8850' });
    setSettled(m, 50_00n);
    await svc.runDue(new Date(Date.now() + 60_000), { merchantIds: [m.id] });
    expect(await row(id)).toMatchObject({ moneyState: 'frozen', frozenSettledMinor: '5000', unfrozenMinor: '3850' });
    expect(acct(m, 'SETTLED')).toBe(0n);
  });

  it('resumes a loss whose customer-feed call failed, without posting anything twice', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const { id } = await openByCustomer(p);
    pay.down.count = 1;
    const d = await svc.decide(await row(id), 'lost', newId(), null);
    expect(d).toMatchObject({ moneyState: 'repaying', customerSide: 'pending' });
    expect(d.lossEntryId).not.toBeNull();
    await svc.runDue(new Date(Date.now() + 60_000), { merchantIds: [m.id] });
    expect(await row(id)).toMatchObject({ moneyState: 'done', customerSide: 'done' });
    expect(money.received.filter((e) => e.idempotencyKey.includes(id) && e.type === 'merchant_dispute_loss')).toHaveLength(1);
    expect(wallet(p.customer)).toBe(1_000_00n);
  });
});

describe('test mode', () => {
  it('runs the whole flow on the sandbox’s own books, posting nothing', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet', '100.00', 'test');
    const posted = money.received.length;
    const view = await svc.openTest(m, 'test', m.ownerUserId, { paymentId: p.id, reasonCode: 'duplicate', reason: 'Charged twice for one order.' });
    expect(view).toMatchObject({ mode: 'test', state: 'open', money: { state: 'frozen', frozen: '98.50' } });
    const balance = await settlement.balance(m.id, 'test');
    expect(balance.balances[0]).toMatchObject({ disputed: '98.50' });

    const d = await svc.decide(await row(view.id), 'lost', m.ownerUserId, null);
    expect(d).toMatchObject({ state: 'lost', moneyState: 'done', feePaidMinor: '0' });
    expect(money.received.length).toBe(posted);
    expect((await debtsOf(m)).map((x) => [x.kind, x.mode, x.amountMinor])).toEqual([['dispute_fee', 'test', '1500']]);
    const events = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, d.id)).orderBy(asc(merchantEvents.createdAt));
    expect(events.map((e) => e.type)).toEqual(['dispute.opened', 'dispute.resolved']);
    // Test mode publishes nothing to the bus: nobody real to tell.
    expect(await envelopes(Topics.dispute.opened, d.id)).toEqual([]);
  });

  it('refuses a simulated dispute in live mode', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    expect(issue(await refusal(svc.openTest(m, 'live', m.ownerUserId, { paymentId: p.id, reasonCode: 'other', reason: 'Just trying it out.' })))).toBe(
      'test_mode_only',
    );
  });
});

describe('who may review', () => {
  it('never a party to the dispute — not the customer, not anyone on the business’s team', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const d = await row((await openByCustomer(p)).id);
    expect(issue(await refusal(svc.assertReviewer(p.customer, d)))).toBe('party_to_dispute');
    expect(issue(await refusal(svc.assertReviewer(m.ownerUserId, d)))).toBe('party_to_dispute');
    await expect(svc.assertReviewer(newId(), d)).resolves.toBeUndefined();
  });

  it('only the deployment’s listed reviewers, when it lists any', async () => {
    const reviewer = newId();
    process.env.PLATFORM_REVIEWER_IDS = ` ${reviewer} , ${newId()}`;
    try {
      const strict = new DisputesService(db, new MoneyClient(), new CardClient(), new PaymentsClient(), clock, new S3Client(), merchantMetrics());
      expect(issue(await refusal(strict.assertReviewer(newId(), null)))).toBe('not_a_reviewer');
      await expect(strict.assertReviewer(reviewer, null)).resolves.toBeUndefined();
    } finally {
      delete process.env.PLATFORM_REVIEWER_IDS;
    }
  });
});

describe('reading', () => {
  it('lists per business and per customer, sums the queue, and shows what can still be disputed', async () => {
    const m = await shop();
    const p = await paid(m, 'wallet');
    const q = await paid(m, 'wallet', '50.00');
    const a = await openByCustomer(p);
    await openByCustomer(q, '20.00');

    const list = await svc.list(m.id, 'live', {});
    expect(list.data.map((d) => d.amount).sort()).toEqual(['100.00', '20.00']);
    expect((await svc.list(m.id, 'live', { state: 'won' })).data).toEqual([]);
    const summary = await svc.summary(m.id, 'live');
    expect(summary.data).toEqual([
      expect.objectContaining({ asset: 'USD', active: 2, atRisk: '120.00', last90Days: expect.objectContaining({ won: 0, lost: 0, winRate: null }) }),
    ]);

    const mine = await svc.mine(p.customer, {});
    expect(mine.data.map((d) => d.id)).toEqual([a.id]);
    expect(mine.data[0]).toMatchObject({ merchant: { id: m.id, name: 'Dispute & Co' } });
    const payable = await svc.myPayments(q.customer, {});
    expect(payable.data[0]).toMatchObject({ id: q.id, disputable: '0.00', dispute: { state: 'open' } });
    // The transaction detail screen's read: the same row, one payment at a time,
    // and only ever the customer's own.
    expect(await svc.myPayment(q.customer, q.id)).toEqual(payable.data[0]);
    await expect(svc.myPayment(p.customer, q.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.myPayment(q.customer, 'not-a-uuid')).rejects.toMatchObject({ code: 'not_found' });

    await svc.decide(await row(a.id), 'won', newId(), null);
    const queue = await svc.adminQueue({ state: 'won' });
    expect(queue.data.some((d) => d.id === a.id)).toBe(true);
    expect((await svc.adminQueue({})).data.every((d) => d.state === 'review')).toBe(true);
  });
});
