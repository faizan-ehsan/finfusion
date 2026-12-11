import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../../cards/cards.service.js';
import { WalletTokensService } from '../../wallet/wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../../wallet/wallet.gateway.js';
import { AuthorizationsService } from '../../authorizations/authorizations.service.js';
import { IdempotencyService } from '../../network/idempotency.service.js';
import { authorizations, simMerchants } from '../../db/schema.js';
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
 * FinFusion as its own acquirer (M06): a merchant registered on the network may
 * capture, void, refund and read the authorizations made *at itself*, and
 * charge a card saved with it without a challenge — and nothing else.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;
let auth: AuthorizationsService;
let acquirer: AcquirerService;
let api: AcquirerController;
const KEY = 'dev-internal-key';

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = KEY;
  const metrics = cardMetrics();
  const limits = new LimitsService(db);
  const client = new MoneyClient();
  cards = new CardsService(db, new VaultService(db), limits, client, metrics, new WalletTokensService(db, new SimWalletProvisioningAdapter()));
  auth = new AuthorizationsService(db, limits, client, metrics);
  acquirer = new AcquirerService(db, client);
  api = new AcquirerController(acquirer, auth, new IdempotencyService(db));
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

async function cardholder(funds = 1_000_00n) {
  const userId = newUserId();
  fundFake(money, userId, 'USD', funds);
  const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);
  return { userId, card };
}

async function shop(name = 'Chai & Co') {
  const id = randomUUID();
  await api.register(KEY, id, { name, mcc: '5812', country: 'PK' });
  return { id, networkId: networkMerchantId(id) };
}

const key = () => `acq-${randomUUID()}`;

describe('registering on the network', () => {
  it('creates the network merchant, and updates it in place', async () => {
    const s = await shop('First Name');
    await api.register(KEY, s.id, { name: 'Renamed', mcc: '5814', country: 'PK' });
    const [row] = await db.db.select().from(simMerchants).where(eq(simMerchants.id, s.networkId));
    expect(row).toMatchObject({ name: 'Renamed', mcc: '5814', acquirerMerchantId: s.id });
  });

  it('keeps real merchants out of the curated demo directory', async () => {
    const s = await shop();
    const directory = await cards.simulatedMerchants();
    expect(directory.map((m) => m.id)).not.toContain(s.networkId);
    expect(directory.map((m) => m.id)).toContain('mrc-daily-grocer');
  });

  it('refuses a call without the internal key', () => {
    expect(() => api.register('wrong', randomUUID(), { name: 'X', mcc: '5812', country: 'PK' })).toThrow(/internal key/);
  });

  it('refuses an ffm- id that does not match its merchant, at the database', async () => {
    await expect(
      db.db.insert(simMerchants).values({ id: 'ffm-not-a-match', name: 'X', mcc: '5812', country: 'PK', category: 'merchant', acquirerMerchantId: randomUUID() }),
    ).rejects.toThrow();
  });
});

describe('a cardholder pays a FinFusion merchant; the merchant captures', () => {
  it('records where the authorization was made and who started it', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '20.00', asset: 'USD', channel: 'online' }, userId);
    const [row] = await db.db.select().from(authorizations).where(eq(authorizations.id, a.authorizationId));
    expect(row).toMatchObject({ merchantId: s.networkId, initiatedBy: 'cardholder', merchantName: 'Chai & Co' });
  });

  it('lets that merchant capture, read and refund it — and no other merchant', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const other = await shop('Someone Else');
    const a = await auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '20.00', asset: 'USD', channel: 'online' }, userId);

    await expect(api.capture(KEY, key(), other.id, { authorizationId: a.authorizationId })).rejects.toMatchObject({ status: 404 });
    await expect(api.read(KEY, other.id, a.authorizationId)).rejects.toMatchObject({ status: 404 });

    const cap = await api.capture(KEY, key(), s.id, { authorizationId: a.authorizationId });
    expect(cap.amount).toBe('20.00');
    const view = await api.read(KEY, s.id, a.authorizationId);
    expect(view).toMatchObject({ status: 'captured', captured: '20.00', card: { last4: card.last4 } });
    expect(view.captures).toHaveLength(1);

    await expect(api.refund(KEY, key(), other.id, { captureId: cap.captureId })).rejects.toMatchObject({ status: 404 });
    const before = fakeBalance(money, userId, 'USD');
    const refund = await api.refund(KEY, key(), s.id, { captureId: cap.captureId, amount: '5.00', reason: 'One item returned' });
    expect(refund.amount).toBe('5.00');
    expect(fakeBalance(money, userId, 'USD') - before).toBe(5_00n);
  });

  it('captures once for a retried request with the same key', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '12.00', asset: 'USD', channel: 'online' }, userId);
    const k = key();
    const first = await api.capture(KEY, k, s.id, { authorizationId: a.authorizationId });
    const again = await api.capture(KEY, k, s.id, { authorizationId: a.authorizationId });
    expect(again.captureId).toBe(first.captureId);
  });

  it('lets the merchant void what it will not capture', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '9.00', asset: 'USD', channel: 'online' }, userId);
    await api.void(KEY, key(), s.id, { authorizationId: a.authorizationId });
    expect((await api.read(KEY, s.id, a.authorizationId)).status).toBe('voided');
  });

  it('shows an open challenge to the merchant waiting on it', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '80.00', asset: 'USD', channel: 'online' }, userId);
    expect(a.status).toBe('pending_3ds');
    const view = await api.read(KEY, s.id, a.authorizationId);
    expect(view.status).toBe('pending_3ds');
    expect(view.challenge?.challengeId).toBe(a.challengeId);
  });
});

describe('a cardholder pays at a FinFusion checkout (cardholder-initiated, by card id)', () => {
  it('approves a small payment and keeps the token out of the answer unless asked', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await api.cardholderAuthorize(KEY, key(), s.id, { userId, cardId: card.id, amount: '20.00', asset: 'USD' });
    expect(a).toMatchObject({ status: 'approved', amount: '20.00', card: { last4: card.last4 }, credential: null });
    expect(JSON.stringify(a)).not.toContain(card.networkToken);
    const [row] = await db.db.select().from(authorizations).where(eq(authorizations.id, a.authorizationId));
    expect(row).toMatchObject({ merchantId: s.networkId, initiatedBy: 'cardholder' });
  });

  it('challenges above the 3-D Secure floor, exactly as at any merchant', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await api.cardholderAuthorize(KEY, key(), s.id, { userId, cardId: card.id, amount: '80.00', asset: 'USD' });
    expect(a.status).toBe('pending_3ds');
    expect(a.challengeId).toBeTruthy();
    // The cardholder answers with their own token, and the merchant then sees it approved.
    await auth.verifyThreeDs(a.challengeId!, a.demoCode!, userId);
    expect((await api.read(KEY, s.id, a.authorizationId)).status).toBe('approved');
  });

  it('hands back a credential-on-file token only when asked to store one', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await api.cardholderAuthorize(KEY, key(), s.id, { userId, cardId: card.id, amount: '10.00', asset: 'USD', storeCredential: true });
    expect(a.credential).toMatchObject({ token: card.networkToken, last4: card.last4 });
    // And the token then works for a merchant-initiated charge at that merchant, unchallenged.
    const mit = await api.authorize(KEY, key(), s.id, { token: a.credential!.token, amount: '75.00', asset: 'USD' });
    expect(mit.status).toBe('approved');
  });

  it('answers someone else’s card, or no card, with the same 404', async () => {
    const { card } = await cardholder();
    const s = await shop();
    await expect(
      api.cardholderAuthorize(KEY, key(), s.id, { userId: newUserId(), cardId: card.id, amount: '5.00', asset: 'USD' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      api.cardholderAuthorize(KEY, key(), s.id, { userId: newUserId(), cardId: randomUUID(), amount: '5.00', asset: 'USD' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('declines (402) when the card cannot pay, and answers a retry the same way without a second attempt', async () => {
    const { userId, card } = await cardholder(1_00n);
    const s = await shop();
    const k = key();
    const body = { userId, cardId: card.id, amount: '30.00', asset: 'USD' };
    await expect(api.cardholderAuthorize(KEY, k, s.id, body)).rejects.toMatchObject({ code: 'declined' });
    await expect(api.cardholderAuthorize(KEY, k, s.id, body)).rejects.toMatchObject({ code: 'declined' });
    const rows = await db.db.select().from(authorizations).where(eq(authorizations.cardId, card.id));
    expect(rows).toHaveLength(1);
  });

  it('refuses a call without the internal key or an idempotency key', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    expect(() => api.cardholderAuthorize('wrong', key(), s.id, { userId, cardId: card.id, amount: '5.00', asset: 'USD' })).toThrow(/internal key/);
    await expect(
      api.cardholderAuthorize(KEY, undefined, s.id, { userId, cardId: card.id, amount: '5.00', asset: 'USD' }),
    ).rejects.toMatchObject({ code: 'validation_error' });
  });
});

describe('merchant-initiated charges on a saved card', () => {
  it('approve without a challenge, even above the 3DS floor', async () => {
    const { card } = await cardholder();
    const s = await shop();
    const a = await api.authorize(KEY, key(), s.id, { token: card.networkToken, amount: '80.00', asset: 'USD' });
    expect(a.status).toBe('approved');
    const [row] = await db.db.select().from(authorizations).where(eq(authorizations.id, a.authorizationId));
    expect(row).toMatchObject({ initiatedBy: 'merchant', merchantId: s.networkId });
  });

  it('still obey the card’s controls — a frozen card is blocked (403), and no money is held', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    await cards.setFrozen(card.id, userId, true);
    const before = fakeBalance(money, userId, 'USD');
    await expect(api.authorize(KEY, key(), s.id, { token: card.networkToken, amount: '5.00', asset: 'USD' })).rejects.toMatchObject({
      code: 'forbidden',
      details: [{ issue: 'card_frozen' }],
    });
    expect(fakeBalance(money, userId, 'USD')).toBe(before);
  });

  it('are declined (402) when the cardholder cannot pay', async () => {
    const { card } = await cardholder(1_00n);
    const s = await shop();
    await expect(api.authorize(KEY, key(), s.id, { token: card.networkToken, amount: '50.00', asset: 'USD' })).rejects.toMatchObject({
      code: 'declined',
      details: [{ issue: 'insufficient_funds' }],
    });
  });

  it('cannot be started by a cardholder, nor by an acquirer for another merchant', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    await expect(
      auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '5.00', asset: 'USD', channel: 'online', initiatedBy: 'merchant' }, userId),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      auth.authorize({ token: card.networkToken, merchantId: 'mrc-daily-grocer', amount: '5.00', asset: 'USD', channel: 'online', initiatedBy: 'merchant' }, { acquirer: s.networkId }),
    ).rejects.toMatchObject({ status: 404 });
    // And an acquirer cannot present a cardholder's card as if it were the cardholder.
    await expect(
      auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '5.00', asset: 'USD', channel: 'online' }, { acquirer: s.networkId }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('can never sit waiting on a challenge, at the database', async () => {
    const { userId, card } = await cardholder();
    const s = await shop();
    const a = await auth.authorize({ token: card.networkToken, merchantId: s.networkId, amount: '80.00', asset: 'USD', channel: 'online' }, userId);
    await expect(
      db.db.execute(sql`UPDATE cards.authorizations SET initiated_by = 'merchant' WHERE id = ${a.authorizationId}`),
    ).rejects.toThrow();
  });
});

describe('keeping a card on file without a charge (P6.6, a free trial)', () => {
  it('answers a good card with its credential, and moves nothing', async () => {
    const { userId, card } = await cardholder(0n);
    const s = await shop();
    const before = await db.db.select().from(authorizations).where(eq(authorizations.cardId, card.id));
    const ok = await api.cardholderVerify(KEY, s.id, { userId, cardId: card.id, asset: 'USD' });
    expect(ok).toMatchObject({ verified: true, card: { last4: card.last4 }, credential: { token: card.networkToken, last4: card.last4 } });
    // A zero-amount check is not a purchase: no authorization, no hold, even on an empty wallet.
    expect(await db.db.select().from(authorizations).where(eq(authorizations.cardId, card.id))).toHaveLength(before.length);
  });

  it('refuses what an authorization would: frozen, online payments off, a blocked category, the wrong currency', async () => {
    const s = await shop();
    const frozen = await cardholder();
    await cards.setFrozen(frozen.card.id, frozen.userId, true);
    await expect(api.cardholderVerify(KEY, s.id, { userId: frozen.userId, cardId: frozen.card.id, asset: 'USD' })).rejects.toMatchObject({
      code: 'declined',
      details: [{ issue: 'card_frozen' }],
    });
    const offline = await cardholder();
    await cards.updateControls(offline.card.id, offline.userId, { online: false });
    await expect(api.cardholderVerify(KEY, s.id, { userId: offline.userId, cardId: offline.card.id, asset: 'USD' })).rejects.toMatchObject({
      details: [{ issue: 'channel_blocked' }],
    });
    const blocked = await cardholder();
    await cards.updateControls(blocked.card.id, blocked.userId, { blockedMccs: ['5812'] });
    await expect(api.cardholderVerify(KEY, s.id, { userId: blocked.userId, cardId: blocked.card.id, asset: 'USD' })).rejects.toMatchObject({
      details: [{ issue: 'mcc_blocked' }],
    });
    const other = await cardholder();
    await expect(api.cardholderVerify(KEY, s.id, { userId: other.userId, cardId: other.card.id, asset: 'PKR' })).rejects.toMatchObject({
      details: [{ issue: 'wrong_currency' }],
    });
  });

  it("refuses a single-use card, someone else's card, an unknown merchant, and a caller without the key", async () => {
    const s = await shop();
    const userId = newUserId();
    fundFake(money, userId, 'USD', 1_000_00n);
    const once = await cards.create(userId, { type: 'disposable', asset: 'USD' } as never);
    await expect(api.cardholderVerify(KEY, s.id, { userId, cardId: once.id, asset: 'USD' })).rejects.toMatchObject({
      details: [{ field: 'cardId', issue: 'single_use_card' }],
    });
    const mine = await cardholder();
    await expect(api.cardholderVerify(KEY, s.id, { userId: newUserId(), cardId: mine.card.id, asset: 'USD' })).rejects.toMatchObject({ status: 404 });
    await expect(api.cardholderVerify(KEY, randomUUID(), { userId: mine.userId, cardId: mine.card.id, asset: 'USD' })).rejects.toMatchObject({
      details: [{ field: 'merchantId', issue: 'unknown_merchant' }],
    });
    expect(() => api.cardholderVerify('wrong', s.id, { userId: mine.userId, cardId: mine.card.id, asset: 'USD' })).toThrow(/internal key/);
  });
});
