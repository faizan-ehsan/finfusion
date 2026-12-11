import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../../cards/cards.service.js';
import { AuthorizationsService, SYSTEM } from '../../authorizations/authorizations.service.js';
import { WalletTokensService } from '../wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../wallet.gateway.js';
import { authorizations, cardEvents, cardTokens, outbox } from '../../db/schema.js';
import {
  cardMetrics,
  cardsDb,
  closeCardsDb,
  fundFake,
  newUserId,
  startFakeMoney,
  type CardsDb,
  type FakeMoney,
} from '../../__tests__/integration/harness.js';

/**
 * Apple Pay / Google Pay against real Postgres (P5.11).
 *
 * The claim `wallet-tokens.service.ts` makes is that a wallet token is a real,
 * separate credential: the network accepts it, it spends *the card* under the
 * card's own rules, freezing the card stops it, and removing it stops it
 * without touching the card. Each of those is asserted here rather than
 * inferred from the code that says so.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;
let auth: AuthorizationsService;
let wallet: WalletTokensService;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  const metrics = cardMetrics();
  const limits = new LimitsService(db);
  const client = new MoneyClient();
  wallet = new WalletTokensService(db, new SimWalletProvisioningAdapter());
  cards = new CardsService(db, new VaultService(db), limits, client, metrics, wallet);
  auth = new AuthorizationsService(db, limits, client, metrics);
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

async function issued(type: 'virtual' | 'disposable' = 'virtual') {
  const userId = newUserId();
  fundFake(money, userId, 'USD', 1_000_00n);
  const card = await cards.create(userId, {
    type,
    asset: 'USD',
    ...(type === 'disposable' ? { merchantLock: 'mrc-daily-grocer' } : {}),
  });
  return { userId, card };
}

async function tap(cardId: string, userId: string, tokenId: string, amount = '9.99') {
  const { tokenRef, asset } = await wallet.refFor(cardId, userId, tokenId);
  return auth.authorize(
    { token: tokenRef, merchantId: 'mrc-daily-grocer', amount, asset, channel: 'contactless' },
    userId,
  );
}

describe('provisioning', () => {
  it('creates a token whose device last four differs from the card’s', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, {
      wallet: 'apple_pay',
      deviceName: 'Ayesha’s iPhone',
    });

    expect(token.status).toBe('active');
    expect(token.walletName).toBe('Apple Pay');
    expect(token.dpanLast4).toMatch(/^\d{4}$/);
    expect(token.dpanLast4).not.toBe(card.last4);
    // The view never carries the credential itself.
    expect(JSON.stringify(token)).not.toMatch(/wtk_/);
  });

  it('is a retry, not a second token, on the same phone', async () => {
    const { userId, card } = await issued();
    const a = await wallet.provision(card.id, userId, { wallet: 'google_pay', deviceName: 'Pixel 8' });
    const b = await wallet.provision(card.id, userId, { wallet: 'google_pay', deviceName: 'pixel 8' });
    expect(b.id).toBe(a.id);
    expect(await wallet.list(card.id, userId)).toHaveLength(1);
  });

  it('writes the audit row and a catalogue-valid event, neither with the token reference', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, {
      wallet: 'apple_pay',
      deviceName: 'Watch',
    });

    const audit = await db.db
      .select()
      .from(cardEvents)
      .where(and(eq(cardEvents.cardId, card.id), eq(cardEvents.kind, 'card.wallet_provisioned')));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].detail)).not.toMatch(/wtk_/);

    const rows = await db.db.select().from(outbox).where(eq(outbox.topic, Topics.card.walletProvisioned));
    const mine = rows.filter(
      (r) => (r.payload as { payload?: { tokenId?: string } }).payload?.tokenId === token.id,
    );
    expect(mine).toHaveLength(1);
    const result = validateEvent(mine[0].topic, mine[0].payload);
    expect(result.ok, result.ok ? '' : `${result.where}: ${result.message}`).toBe(true);
    expect(JSON.stringify(mine[0].payload)).not.toMatch(/wtk_/);
  });

  it('refuses a frozen card, and a single-use one', async () => {
    const frozen = await issued();
    await cards.setFrozen(frozen.card.id, frozen.userId, true);
    await expect(
      wallet.provision(frozen.card.id, frozen.userId, { wallet: 'apple_pay', deviceName: 'Phone' }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    const single = await issued('disposable');
    await expect(
      wallet.provision(single.card.id, single.userId, { wallet: 'apple_pay', deviceName: 'Phone' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('stops at five phones', async () => {
    const { userId, card } = await issued();
    for (let i = 1; i <= 5; i++) {
      await wallet.provision(card.id, userId, { wallet: 'google_pay', deviceName: `Device ${i}` });
    }
    await expect(
      wallet.provision(card.id, userId, { wallet: 'google_pay', deviceName: 'Device 6' }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });

  it('a stranger cannot see, add to, or remove from someone else’s card', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, { wallet: 'apple_pay', deviceName: 'Phone' });
    const stranger = newUserId();

    await expect(wallet.list(card.id, stranger)).rejects.toThrow('Card not found');
    await expect(
      wallet.provision(card.id, stranger, { wallet: 'apple_pay', deviceName: 'Mine now' }),
    ).rejects.toThrow('Card not found');
    await expect(wallet.remove(card.id, stranger, token.id)).rejects.toThrow('Card not found');
    await expect(wallet.refFor(card.id, stranger, token.id)).rejects.toThrow('Card not found');
  });
});

describe('the token is a real credential for the card', () => {
  it('pays, and the purchase records which wallet', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, { wallet: 'apple_pay', deviceName: 'Phone' });

    const paid = await tap(card.id, userId, token.id);
    expect(paid.status).toBe('approved');

    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, paid.authorizationId));
    expect(row.cardId).toBe(card.id);
    expect(row.wallet).toBe('apple_pay');

    const detail = await cards.detail(card.id, userId);
    expect(detail.transactions[0].wallet).toBe('apple_pay');
    expect(detail.walletTokens.map((t) => t.id)).toContain(token.id);
  });

  it('stops when the card is frozen — the token has no freeze of its own to forget', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, { wallet: 'google_pay', deviceName: 'Phone' });
    await cards.setFrozen(card.id, userId, true);

    await expect(tap(card.id, userId, token.id)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
  });

  it('stops when removed, and the card itself keeps working', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, { wallet: 'apple_pay', deviceName: 'Lost phone' });
    const { tokenRef } = await wallet.refFor(card.id, userId, token.id);

    const removed = await wallet.remove(card.id, userId, token.id);
    expect(removed.status).toBe('removed');

    // Presented directly, the dead reference is an unknown credential — the
    // same answer as a token that never existed.
    await expect(
      auth.authorize(
        { token: tokenRef, merchantId: 'mrc-daily-grocer', amount: '1.00', asset: 'USD', channel: 'contactless' },
        SYSTEM,
      ),
    ).rejects.toThrow('Unknown card token');

    const plastic = await auth.authorize(
      { token: card.networkToken, merchantId: 'mrc-daily-grocer', amount: '1.00', asset: 'USD', channel: 'pos' },
      SYSTEM,
    );
    expect(plastic.status).toBe('approved');

    const [stored] = await db.db.select().from(cardTokens).where(eq(cardTokens.id, token.id));
    expect(stored.removedAt).not.toBeNull();
  });

  it('removing twice is harmless', async () => {
    const { userId, card } = await issued();
    const token = await wallet.provision(card.id, userId, { wallet: 'apple_pay', deviceName: 'Phone' });
    await wallet.remove(card.id, userId, token.id);
    const again = await wallet.remove(card.id, userId, token.id);
    expect(again.status).toBe('removed');
  });
});

describe('transaction detail', () => {
  it('shows every step, and what can still be returned', async () => {
    const { userId, card } = await issued();
    const approved = await auth.authorize(
      { token: card.networkToken, merchantId: 'mrc-daily-grocer', amount: '50.00', asset: 'USD', channel: 'pos' },
      SYSTEM,
    );
    const captured = await auth.capture(approved.authorizationId, undefined, SYSTEM);
    await auth.refund(captured.captureId, '10.00', 'one item back', SYSTEM);
    await auth.chargeback(captured.captureId, '5.00', '13.1', 'Not as described', SYSTEM);

    const view = await cards.transaction(card.id, approved.authorizationId, userId);

    expect(view.transaction.status).toBe('captured');
    expect(view.transaction.refunded).toBe('10.00');
    expect(view.transaction.disputed).toBe('5.00');
    expect(view.captures).toHaveLength(1);
    expect(view.captures[0]).toMatchObject({
      amount: '50.00',
      refunded: '10.00',
      disputed: '5.00',
      returnable: '35.00',
    });

    const kinds = view.timeline.map((t) => t.kind);
    expect(kinds).toEqual([
      'card.auth_requested',
      'card.auth_approved',
      'card.captured',
      'card.refunded',
      'card.charged_back',
    ]);
    expect(view.timeline.find((t) => t.kind === 'card.charged_back')?.detail).toBe('13.1');

    // The list carries the same totals, so a refunded row reads as one.
    const detail = await cards.detail(card.id, userId);
    const row = detail.transactions.find((t) => t.id === approved.authorizationId);
    expect(row?.refunded).toBe('10.00');
    expect(row?.disputed).toBe('5.00');
  });

  it('carries the live challenge while a purchase waits on one', async () => {
    const { userId, card } = await issued();
    const pending = await auth.authorize(
      { token: card.networkToken, merchantId: 'mrc-streamly', amount: '10.00', asset: 'USD', channel: 'online' },
      SYSTEM,
    );
    const view = await cards.transaction(card.id, pending.authorizationId, userId);
    expect(view.challengeId).toBe(pending.challengeId);
    expect(view.timeline.map((t) => t.kind)).toContain('card.3ds_issued');
  });

  it('is a 404 for a stranger, and for a real purchase asked for under the wrong card', async () => {
    const a = await issued();
    const b = await issued();
    const bought = await auth.authorize(
      { token: a.card.networkToken, merchantId: 'mrc-daily-grocer', amount: '3.00', asset: 'USD', channel: 'pos' },
      SYSTEM,
    );

    await expect(cards.transaction(a.card.id, bought.authorizationId, b.userId)).rejects.toThrow(
      'Card not found',
    );
    // B's own card, A's purchase: the pair must match.
    await expect(cards.transaction(b.card.id, bought.authorizationId, b.userId)).rejects.toThrow(
      'Transaction not found',
    );
  });
});
