import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { Topics, validateEvent, type EventEnvelope } from '@finfusion/events';
import { coa } from '@finfusion/ledger-kit';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../../cards/cards.service.js';
import { WalletTokensService } from '../../wallet/wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../../wallet/wallet.gateway.js';
import { AuthorizationsService } from '../../authorizations/authorizations.service.js';
import { IdempotencyService } from '../../network/idempotency.service.js';
import { cardEvents, chargebacks, outbox } from '../../db/schema.js';
import { forMerchant } from '../../events/outbox.relay.js';
import { AcquirerService, networkMerchantId } from '../acquirer.service.js';
import { AcquirerController } from '../acquirer.controller.js';
import {
  cardMetrics,
  cardsDb,
  closeCardsDb,
  fakeBalance,
  fundFake,
  newUserId,
  startFakeMoney,
  type CardsDb,
  type FakeMoney,
} from '../../__tests__/integration/harness.js';

/**
 * Chargebacks at FinFusion merchants (P6.8): who started one decides where it
 * goes — a cardholder's opens a dispute at the merchant, an acquirer's is a
 * dispute the merchant lost — and only a cardholder's can be reversed (S30),
 * collecting what the cardholder still has and booking the rest to losses.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;
let auth: AuthorizationsService;
let api: AcquirerController;
const KEY = 'dev-internal-key';

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = KEY;
  const limits = new LimitsService(db);
  const client = new MoneyClient();
  cards = new CardsService(db, new VaultService(db), limits, client, cardMetrics(), new WalletTokensService(db, new SimWalletProvisioningAdapter()));
  auth = new AuthorizationsService(db, limits, client, cardMetrics());
  api = new AcquirerController(new AcquirerService(db, client), auth, new IdempotencyService(db));
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

const key = () => `cb-${randomUUID()}`;
const settlementCard = () => money.ledger.balances.get(coa.settlement('CARD', 'USD').code) ?? 0n;
const losses = () => money.ledger.balances.get(coa.losses('CHARGEBACKS', 'USD').code) ?? 0n;

/** A purchase of `amount` at a FinFusion merchant, captured. */
async function purchase(amount = '40.00', funds = 1_000_00n) {
  const userId = newUserId();
  fundFake(money, userId, 'USD', funds);
  const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);
  const merchantId = randomUUID();
  await api.register(KEY, merchantId, { name: 'Lamp Shop', mcc: '5712', country: 'PK' });
  const a = await auth.authorize({ token: card.networkToken, merchantId: networkMerchantId(merchantId), amount, asset: 'USD', channel: 'online' }, userId);
  const cap = await api.capture(KEY, key(), merchantId, { authorizationId: a.authorizationId });
  return { userId, card, merchantId, captureId: cap.captureId };
}

async function opened(chargebackId: string): Promise<EventEnvelope> {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, Topics.card.chargebackOpened));
  return rows.map((r) => r.payload as EventEnvelope).find((e) => (e.payload as { chargebackId: string }).chargebackId === chargebackId)!;
}

describe('who started a chargeback', () => {
  it('a cardholder’s carries the merchant it was made at, and is for that merchant to answer', async () => {
    const p = await purchase();
    const cb = await auth.chargeback(p.captureId, undefined, '13.1', 'Merchandise not received', p.userId);
    const [row] = await db.db.select().from(chargebacks).where(eq(chargebacks.id, cb.chargebackId));
    expect(row.initiatedBy).toBe('cardholder');
    const env = await opened(cb.chargebackId);
    expect(validateEvent(Topics.card.chargebackOpened, env)).toEqual({ ok: true });
    expect(env.payload).toMatchObject({ initiatedBy: 'cardholder', networkMerchantId: networkMerchantId(p.merchantId), merchantName: 'Lamp Shop' });
    expect(forMerchant(Topics.card.chargebackOpened, env.payload as Record<string, unknown>)).toBe(true);
  });

  it('an acquirer’s is a lost dispute returned to the card — not one to send back to the merchant', async () => {
    const p = await purchase();
    const before = fakeBalance(money, p.userId, 'USD');
    const cb = await api.chargeback(KEY, key(), p.merchantId, { captureId: p.captureId, reasonCode: 'FF-LOST', reason: 'Dispute decided for the customer' });
    expect(fakeBalance(money, p.userId, 'USD') - before).toBe(40_00n);
    const env = await opened(cb.chargebackId);
    expect(env.payload).toMatchObject({ initiatedBy: 'acquirer' });
    expect(forMerchant(Topics.card.chargebackOpened, env.payload as Record<string, unknown>)).toBe(false);
  });

  it('an acquirer may only return a purchase made at itself', async () => {
    const p = await purchase();
    const other = randomUUID();
    await api.register(KEY, other, { name: 'Elsewhere', mcc: '5712', country: 'PK' });
    await expect(api.chargeback(KEY, key(), other, { captureId: p.captureId, reasonCode: 'FF-LOST', reason: 'x' })).rejects.toMatchObject({ status: 404 });
  });

  it('a purchase at a simulated merchant is never sent to the merchant service', () => {
    expect(forMerchant(Topics.card.chargebackOpened, { initiatedBy: 'cardholder', networkMerchantId: 'mrc-daily-grocer' })).toBe(false);
    expect(forMerchant(Topics.card.chargebackOpened, { initiatedBy: 'cardholder' })).toBe(false);
    expect(forMerchant(Topics.card.captured, { initiatedBy: 'cardholder', networkMerchantId: 'ffm-x' })).toBe(false);
  });
});

describe('S30 — reversing a chargeback the merchant won', () => {
  it('takes the money back from the cardholder, once, and says so', async () => {
    const p = await purchase();
    const cb = await auth.chargeback(p.captureId, undefined, '13.1', 'Not received', p.userId);
    const held = fakeBalance(money, p.userId, 'USD');
    const position = settlementCard();

    const r = await api.reverseChargeback(KEY, p.merchantId, cb.chargebackId);
    expect(r).toMatchObject({ chargebackId: cb.chargebackId, amount: '40.00', collected: '40.00', uncollected: '0.00' });
    expect(r.entryId).toBeTruthy();
    expect(held - fakeBalance(money, p.userId, 'USD')).toBe(40_00n);
    expect(settlementCard() - position).toBe(40_00n);

    // Asking again answers the first reversal and moves nothing.
    const again = await api.reverseChargeback(KEY, p.merchantId, cb.chargebackId);
    expect(again).toEqual(r);
    expect(held - fakeBalance(money, p.userId, 'USD')).toBe(40_00n);

    const rows = await db.db.select().from(outbox).where(eq(outbox.topic, Topics.card.chargebackReversed));
    const env = rows.map((x) => x.payload as EventEnvelope).filter((e) => (e.payload as { chargebackId: string }).chargebackId === cb.chargebackId);
    expect(env).toHaveLength(1);
    expect(validateEvent(Topics.card.chargebackReversed, env[0])).toEqual({ ok: true });
    const events = await db.db
      .select()
      .from(cardEvents)
      .where(and(eq(cardEvents.cardId, p.card.id), eq(cardEvents.kind, 'card.chargeback_reversed')));
    expect(events).toHaveLength(1);
  });

  it('collects what the cardholder still has, and books the rest to the issuer’s losses', async () => {
    const p = await purchase('40.00', 40_00n);
    const cb = await auth.chargeback(p.captureId, undefined, '13.1', 'Not received', p.userId);
    // The 40.00 came back, and they spent 30.00 of it.
    money.ledger.balances.set(coa.user(p.userId, 'USD', 'AVAILABLE').code, 10_00n);
    const lost = losses();
    const r = await api.reverseChargeback(KEY, p.merchantId, cb.chargebackId);
    expect(r).toMatchObject({ collected: '10.00', uncollected: '30.00' });
    expect(fakeBalance(money, p.userId, 'USD')).toBe(0n);
    expect(losses() - lost).toBe(-30_00n);
  });

  it('stores the split before it posts, and a retry after an outage posts exactly that split', async () => {
    const p = await purchase();
    const cb = await auth.chargeback(p.captureId, undefined, '13.1', 'Not received', p.userId);
    money.ledger.failNext.count = 1;
    money.ledger.failNext.status = 503;
    await expect(api.reverseChargeback(KEY, p.merchantId, cb.chargebackId)).rejects.toThrow();
    const [planned] = await db.db.select().from(chargebacks).where(eq(chargebacks.id, cb.chargebackId));
    expect(planned).toMatchObject({ reversalCollectedMinor: '4000', reversalUncollectedMinor: '0', reversedAt: null, reversalEntryId: null });
    const r = await api.reverseChargeback(KEY, p.merchantId, cb.chargebackId);
    expect(r).toMatchObject({ collected: '40.00', uncollected: '0.00' });
    const posted = money.ledger.received.filter((e) => e.idempotencyKey === `card-chargeback-reversal:${cb.chargebackId}`);
    expect(posted).toHaveLength(1);
  });

  it('re-plans a stored split the ledger refuses — the cardholder spent it before the retry', async () => {
    const p = await purchase();
    const cb = await auth.chargeback(p.captureId, undefined, '13.1', 'Not received', p.userId);
    money.ledger.failNext.count = 1;
    money.ledger.failNext.status = 503;
    await expect(api.reverseChargeback(KEY, p.merchantId, cb.chargebackId)).rejects.toThrow();
    money.ledger.balances.set(coa.user(p.userId, 'USD', 'AVAILABLE').code, 10_00n);
    const r = await api.reverseChargeback(KEY, p.merchantId, cb.chargebackId);
    expect(r).toMatchObject({ collected: '10.00', uncollected: '30.00' });
    expect(fakeBalance(money, p.userId, 'USD')).toBe(0n);
  });

  it('refuses a chargeback the acquirer started, and one at another merchant', async () => {
    const p = await purchase();
    const mine = await api.chargeback(KEY, key(), p.merchantId, { captureId: p.captureId, amount: '10.00', reasonCode: 'FF-LOST', reason: 'Lost' });
    await expect(api.reverseChargeback(KEY, p.merchantId, mine.chargebackId)).rejects.toMatchObject({ details: [{ issue: 'chargeback_not_reversible' }] });

    const cb = await auth.chargeback(p.captureId, '10.00', '13.1', 'Not received', p.userId);
    const other = randomUUID();
    await api.register(KEY, other, { name: 'Elsewhere', mcc: '5712', country: 'PK' });
    await expect(api.reverseChargeback(KEY, other, cb.chargebackId)).rejects.toMatchObject({ status: 404 });
    await expect(api.reverseChargeback(KEY, p.merchantId, randomUUID())).rejects.toMatchObject({ status: 404 });
    expect(() => api.reverseChargeback('wrong', p.merchantId, cb.chargebackId)).toThrow(/internal key/);
  });
});
