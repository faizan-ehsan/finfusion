import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { InsightsService } from '../../insights/insights.service.js';
import { RiskService } from '../../policy/risk.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MerchantPaymentsService, type MerchantPaymentAuthorization } from '../merchant-payments.service.js';
import { cardActivity, merchantPayments, transactionCategories } from '../../db/schema.js';
import {
  closePaymentsDb,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeKyc,
  startFakeMoney,
  startFakeProfile,
  type FakeKyc,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * The customer's side of paying a FinFusion merchant, and card movements in the
 * feed (M06), against real Postgres.
 *
 * What this has to prove is that a merchant payment is *not a way around*
 * anything: it counts against the same tier limits and velocity as every other
 * outgoing movement (ADR-010), from the moment it is pending — and that the one
 * rule it is exempt from (first-payment-to-a-stranger step-up) is exempted for
 * merchants only.
 */

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let kyc: FakeKyc;
let svc: MerchantPaymentsService;
let risk: RiskService;
let activity: ActivityService;

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  kyc = await startFakeKyc();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  // Low enough to test the large-amount step-up under tier1's ceiling.
  process.env.STEP_UP_USD_THRESHOLD = '500';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';

  const moneyClient = new MoneyClient();
  risk = new RiskService(db, moneyClient, paymentsMetrics());
  activity = new ActivityService(db, moneyClient, new ProfileClient());
  const insights = new InsightsService(db, moneyClient, activity);
  svc = new MerchantPaymentsService(db, risk, moneyClient, insights, new KycClient());
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await kyc.close();
  await closePaymentsDb();
});

function pay(over: Partial<MerchantPaymentAuthorization> = {}): MerchantPaymentAuthorization {
  return {
    paymentId: randomUUID(),
    userId: newUserId(),
    tier: 'tier1',
    hasStepUp: false,
    merchantId: randomUUID(),
    merchantName: 'Chai & Co',
    source: 'checkout',
    description: '2 x masala chai',
    asset: 'USD',
    amountMinor: 25_00n,
    ...over,
  };
}

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal, got success');
}

async function outboundRow(id: string) {
  const rows = await db.db.execute<{ source: string; usd_minor: string }>(
    sql`SELECT source, usd_minor::text FROM payments.outbound_usd WHERE id = ${id}::uuid`,
  );
  return rows[0];
}

describe('authorize', () => {
  it('records the payment pending, and counts it against the limits from that moment', async () => {
    const input = pay();
    const r = await svc.authorize(input);
    expect(r).toMatchObject({ paymentId: input.paymentId, status: 'pending', usdMinor: '2500', replayed: false });

    // In the single view every limit reads — pending included, so two
    // simultaneous checkouts cannot both squeeze under a limit one fits.
    const row = await outboundRow(input.paymentId);
    expect(row, 'a merchant payment is invisible to the limits').toBeDefined();
    expect(row).toMatchObject({ source: 'merchant', usd_minor: '2500' });
  });

  it('answers a retry with the first decision instead of assessing twice', async () => {
    const input = pay();
    await svc.authorize(input);
    const again = await svc.authorize(input);
    expect(again).toMatchObject({ paymentId: input.paymentId, status: 'pending', replayed: true });
    const rows = await db.db.select().from(merchantPayments).where(eq(merchantPayments.id, input.paymentId));
    expect(rows).toHaveLength(1);
  });

  it('refuses a payment id that belongs to another customer or merchant', async () => {
    const input = pay();
    await svc.authorize(input);
    const other = await refusal(svc.authorize({ ...input, userId: newUserId() }));
    expect(other.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);
    const shop = await refusal(svc.authorize({ ...input, merchantId: randomUUID() }));
    expect(shop.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);
  });

  it('does not ask for step-up on the first purchase at a shop — but does for a first send to a person', async () => {
    // The exemption is specific: the same amount, the same never-paid-before
    // counterparty, as a person-to-person send, is stepped up.
    const userId = newUserId();
    const counterparty = randomUUID();
    const ok = await svc.authorize(pay({ userId, merchantId: counterparty }));
    expect(ok.status).toBe('pending');

    const p2p = await refusal(
      risk.assess({
        senderId: userId,
        tier: 'tier1',
        recipientId: randomUUID(),
        asset: 'USD',
        amountMinor: 25_00n,
        hasStepUp: false,
        channel: 'p2p',
        kind: 'p2p',
      }),
    );
    expect(p2p.code).toBe(ErrorCode.STEP_UP_REQUIRED);
    expect(p2p.details?.[0]).toMatchObject({ issue: 'new_recipient' });
  });

  it('still asks for step-up on a large payment, and accepts it once stepped up', async () => {
    const big = pay({ amountMinor: 600_00n });
    const refused = await refusal(svc.authorize(big));
    expect(refused.code).toBe(ErrorCode.STEP_UP_REQUIRED);
    expect(refused.details?.[0]).toMatchObject({ issue: 'large_amount' });
    // Refused means nothing recorded: it must not count against the limits.
    expect(await outboundRow(big.paymentId)).toBeUndefined();

    const ok = await svc.authorize({ ...big, hasStepUp: true });
    expect(ok.status).toBe('pending');
  });

  it('looks the tier up for a mandate charge, which has no token to carry one', async () => {
    // 250 is over tier0's 200 per payment and under tier1's 2,500. Absent a
    // tier, the customer is judged at the tier they hold now — not at tier0.
    const userId = newUserId();
    kyc.tiers.set(userId, 'tier1');
    const ok = await svc.authorize(pay({ userId, tier: undefined, amountMinor: 250_00n, hasStepUp: true }));
    expect(ok.status).toBe('pending');

    // And an unreachable KYC service fails closed, to tier0.
    kyc.down.value = true;
    try {
      const e = await refusal(svc.authorize(pay({ userId, tier: undefined, amountMinor: 250_00n, hasStepUp: true })));
      expect(e.details?.[0]).toMatchObject({ issue: 'per_transaction_limit' });
    } finally {
      kyc.down.value = false;
    }
  });

  it('applies the tier per-payment limit', async () => {
    const e = await refusal(svc.authorize(pay({ tier: 'tier0', amountMinor: 250_00n })));
    expect(e.code).toBe(ErrorCode.LIMIT_EXCEEDED);
    expect(e.details?.[0]).toMatchObject({ issue: 'per_transaction_limit' });
  });

  it('counts pending merchant payments toward the daily limit', async () => {
    // tier0: 500/day. Two pending 190s leave 120; a third 190 does not fit.
    const userId = newUserId();
    await svc.authorize(pay({ userId, tier: 'tier0', amountMinor: 190_00n }));
    await svc.authorize(pay({ userId, tier: 'tier0', amountMinor: 190_00n }));
    const e = await refusal(svc.authorize(pay({ userId, tier: 'tier0', amountMinor: 190_00n })));
    expect(e.code).toBe(ErrorCode.LIMIT_EXCEEDED);
    expect(e.details?.[0]).toMatchObject({ issue: 'daily_limit' });
  });
});

describe('complete and fail', () => {
  it('a failed payment stops counting against the limits, and cannot be revived', async () => {
    const userId = newUserId();
    const first = pay({ userId, tier: 'tier0', amountMinor: 190_00n });
    await svc.authorize(first);
    await svc.authorize(pay({ userId, tier: 'tier0', amountMinor: 190_00n }));

    const failed = await svc.fail(first.paymentId, 'insufficient_funds');
    expect(failed.status).toBe('failed');
    expect(await outboundRow(first.paymentId)).toBeUndefined();

    // With 190 released, another 190 fits under the 500 daily limit.
    const third = await svc.authorize(pay({ userId, tier: 'tier0', amountMinor: 190_00n }));
    expect(third.status).toBe('pending');

    // Idempotent on the same outcome, refused on the opposite one.
    expect((await svc.fail(first.paymentId, 'again')).status).toBe('failed');
    expect((await refusal(svc.complete(first.paymentId, randomUUID()))).code).toBe(ErrorCode.CONFLICT);
    // And a retry of the authorize with the dead id says so.
    expect((await refusal(svc.authorize(first))).code).toBe(ErrorCode.CONFLICT);
  });

  it('completes into the customer feed, named, described, and categorised as shopping', async () => {
    const input = pay({ source: 'pos', description: 'Table 4' });
    await svc.authorize(input);
    const entryId = randomUUID();
    const done = await svc.complete(input.paymentId, entryId);
    expect(done.status).toBe('completed');
    // Replaying completion is safe; failing it afterwards is not.
    expect((await svc.complete(input.paymentId, entryId)).status).toBe('completed');
    expect((await refusal(svc.fail(input.paymentId, 'late'))).code).toBe(ErrorCode.CONFLICT);

    const feed = await activity.list(input.userId, 20);
    const item = feed.data.find((i) => i.id === input.paymentId);
    expect(item, 'a completed merchant payment is missing from the feed').toBeDefined();
    expect(item).toMatchObject({
      kind: 'merchant_payment',
      category: 'pos',
      direction: 'out',
      status: 'completed',
      amount: '25.00',
      total: '25.00',
      counterparty: 'Chai & Co',
      note: 'Table 4',
      entryId,
    });
    expect(item!.from.isSelf).toBe(true);

    const [cat] = await db.db
      .select()
      .from(transactionCategories)
      .where(and(eq(transactionCategories.userId, input.userId), eq(transactionCategories.txId, input.paymentId)));
    expect(cat).toMatchObject({ txKind: 'merchant_payment', category: 'shopping', direction: 'out', counterparty: 'Chai & Co' });
  });

  it('keeps pending payments out of the feed — they are seconds long and already in the limits', async () => {
    const input = pay();
    await svc.authorize(input);
    const feed = await activity.list(input.userId, 20);
    expect(feed.data.find((i) => i.id === input.paymentId)).toBeUndefined();
  });

  it('refuses to complete or fail a payment it has never seen', async () => {
    expect((await refusal(svc.complete(randomUUID(), randomUUID()))).code).toBe(ErrorCode.NOT_FOUND);
    expect((await refusal(svc.fail(randomUUID(), 'x'))).code).toBe(ErrorCode.NOT_FOUND);
  });
});

describe('refunds', () => {
  it('shows a refund arriving from the merchant, once, filed as a refund', async () => {
    const input = pay();
    await svc.authorize(input);
    await svc.complete(input.paymentId, randomUUID());

    const refundId = randomUUID();
    const entryId = randomUUID();
    await svc.recordRefund(input.paymentId, { refundId, amountMinor: 10_00n, entryId });
    // At-least-once delivery from the merchant service: the second is a no-op.
    await svc.recordRefund(input.paymentId, { refundId, amountMinor: 10_00n, entryId });

    const feed = await activity.list(input.userId, 20);
    const refunds = feed.data.filter((i) => i.id === refundId);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      kind: 'merchant_refund',
      direction: 'in',
      amount: '10.00',
      counterparty: 'Chai & Co',
      entryId,
    });
    expect(refunds[0].to.isSelf).toBe(true);

    const [cat] = await db.db
      .select()
      .from(transactionCategories)
      .where(and(eq(transactionCategories.userId, input.userId), eq(transactionCategories.txId, refundId)));
    expect(cat).toMatchObject({ txKind: 'merchant_refund', category: 'refund', direction: 'in' });

    // A refund is money arriving: it must not appear in the outbound view.
    expect(await outboundRow(refundId)).toBeUndefined();
  });

  it('refuses a refund of a payment that never completed, or does not exist', async () => {
    const input = pay();
    await svc.authorize(input);
    const args = { refundId: randomUUID(), amountMinor: 1_00n, entryId: randomUUID() };
    expect((await refusal(svc.recordRefund(input.paymentId, args))).code).toBe(ErrorCode.CONFLICT);
    expect((await refusal(svc.recordRefund(randomUUID(), args))).code).toBe(ErrorCode.NOT_FOUND);
  });
});

describe('card events into the feed (the P5.11 gap)', () => {
  function captured(userId: string, over: Record<string, unknown> = {}) {
    return buildEvent({
      type: Topics.card.captured,
      aggregateId: randomUUID(),
      traceId: randomUUID(),
      payload: {
        captureId: randomUUID(),
        authorizationId: randomUUID(),
        cardId: randomUUID(),
        userId,
        asset: 'USD',
        amount: '42.50',
        remainingAuthorized: '0.00',
        entryId: randomUUID(),
        merchantName: 'Metro Cash & Carry',
        cardLast4: '4242',
        ...over,
      },
    });
  }

  it('lists a capture as money out to the merchant, with the card named in the note', async () => {
    const userId = newUserId();
    const ev = captured(userId);
    expect(await svc.ingestCardEvent(ev)).toEqual({ stored: true });

    const item = await activity.one(userId, ev.id);
    expect(item).toMatchObject({
      kind: 'card',
      category: 'capture',
      direction: 'out',
      amount: '42.50',
      counterparty: 'Metro Cash & Carry',
      note: '•••• 4242',
      status: 'completed',
    });
    // Filed for the budget, below the review threshold — a card is used anywhere.
    const [cat] = await db.db
      .select()
      .from(transactionCategories)
      .where(and(eq(transactionCategories.userId, userId), eq(transactionCategories.txId, ev.id)));
    expect(cat).toMatchObject({ txKind: 'card', category: 'shopping' });
    expect(Number(cat.confidence)).toBeLessThan(0.7);
  });

  it('is idempotent on the envelope, and on the capture id under a new envelope', async () => {
    const userId = newUserId();
    const ev = captured(userId);
    await svc.ingestCardEvent(ev);
    expect(await svc.ingestCardEvent(ev)).toEqual({ stored: false });

    // A re-published event gets a fresh envelope id but carries the same
    // capture: still one purchase, not two.
    const again = { ...ev, id: randomUUID() };
    expect(await svc.ingestCardEvent(again)).toEqual({ stored: false });

    const rows = await db.db.select().from(cardActivity).where(eq(cardActivity.userId, userId));
    expect(rows).toHaveLength(1);
  });

  it('lists a refund and a chargeback credit as money in, from the merchant', async () => {
    const userId = newUserId();
    const cardId = randomUUID();
    const captureId = randomUUID();
    const refund = buildEvent({
      type: Topics.card.refunded,
      aggregateId: randomUUID(),
      traceId: randomUUID(),
      payload: {
        refundId: randomUUID(), captureId, cardId, userId, asset: 'USD', amount: '5.00',
        reason: null, entryId: randomUUID(), merchantName: 'Metro Cash & Carry', cardLast4: '4242',
      },
    });
    const chargeback = buildEvent({
      type: Topics.card.chargebackOpened,
      aggregateId: randomUUID(),
      traceId: randomUUID(),
      payload: {
        chargebackId: randomUUID(), captureId, cardId, userId, asset: 'USD', amount: '7.25',
        reasonCode: '13.1', reason: 'Goods not received', entryId: randomUUID(),
      },
    });
    await svc.ingestCardEvent(refund);
    await svc.ingestCardEvent(chargeback);

    const feed = await activity.list(userId, 20);
    const r = feed.data.find((i) => i.id === refund.id);
    const c = feed.data.find((i) => i.id === chargeback.id);
    expect(r).toMatchObject({ kind: 'card', category: 'refund', direction: 'in', amount: '5.00', counterparty: 'Metro Cash & Carry' });
    // Without merchantName and cardLast4 (older producers): still a readable row.
    expect(c).toMatchObject({ kind: 'card', category: 'chargeback', direction: 'in', amount: '7.25', counterparty: 'Card merchant', note: null });

    const cats = await db.db.select().from(transactionCategories).where(eq(transactionCategories.userId, userId));
    expect(cats.map((x) => x.category).sort()).toEqual(['refund', 'refund']);
  });

  it('lists a reversed chargeback as money out again, to the merchant, once (P6.8, S30)', async () => {
    const userId = newUserId();
    const chargebackId = randomUUID();
    const reversed = buildEvent({
      type: Topics.card.chargebackReversed,
      aggregateId: chargebackId,
      traceId: randomUUID(),
      payload: {
        chargebackId, captureId: randomUUID(), cardId: randomUUID(), userId, asset: 'USD', amount: '20.00',
        collected: '15.00', uncollected: '5.00', entryId: randomUUID(), merchantName: 'Lamp Shop', cardLast4: '4242',
      },
    });
    expect(await svc.ingestCardEvent(reversed)).toEqual({ stored: true });
    expect(await svc.ingestCardEvent({ ...reversed, id: randomUUID() })).toEqual({ stored: false });

    const item = await activity.one(userId, reversed.id);
    // What actually left the wallet is what was collected; the rest was the issuer's loss.
    expect(item).toMatchObject({ kind: 'card', category: 'chargeback_reversal', direction: 'out', amount: '15.00', counterparty: 'Lamp Shop', note: '•••• 4242' });

    // Nothing collected — the cardholder had spent it all — is nothing to list.
    const nothing = buildEvent({
      type: Topics.card.chargebackReversed,
      aggregateId: randomUUID(),
      traceId: randomUUID(),
      payload: { ...(reversed.payload as Record<string, unknown>), chargebackId: randomUUID(), collected: '0.00', uncollected: '20.00' },
    });
    expect(await svc.ingestCardEvent(nothing)).toEqual({ stored: false });
    const rows = await db.db.select().from(cardActivity).where(eq(cardActivity.userId, userId));
    expect(rows).toHaveLength(1);
  });

  it('refuses a topic that is not a card money movement, and a payload that breaks its contract', async () => {
    const userId = newUserId();
    const wrong = { ...captured(userId), type: Topics.card.frozen };
    expect((await refusal(svc.ingestCardEvent(wrong))).code).toBe(ErrorCode.VALIDATION_ERROR);

    const broken = captured(userId, { amount: 'forty-two' });
    const e = await refusal(svc.ingestCardEvent(broken));
    expect(e.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(e.message).toMatch(/Card event rejected/);
    const rows = await db.db.select().from(cardActivity).where(eq(cardActivity.userId, userId));
    expect(rows).toHaveLength(0);
  });

  it('never shows one person’s card movement to another', async () => {
    const owner = newUserId();
    const ev = captured(owner);
    await svc.ingestCardEvent(ev);
    await expect(activity.one(newUserId(), ev.id)).rejects.toThrow(/Activity not found/);
    const feed = await activity.list(newUserId(), 50);
    expect(feed.data.find((i) => i.id === ev.id)).toBeUndefined();
  });
});
