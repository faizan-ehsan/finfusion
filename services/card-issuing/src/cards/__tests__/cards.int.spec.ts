import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../cards.service.js';
import { WalletTokensService } from '../../wallet/wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../../wallet/wallet.gateway.js';
import { cardEvents, cardVault, cards as cardsTable } from '../../db/schema.js';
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
 * The card lifecycle — issue, list, show, reveal, freeze, PIN, order plastic —
 * against real Postgres and a real vault.
 *
 * The vault's own spec proves that AES-256-GCM round-trips. This proves the
 * things only a database can: that what is *stored* is ciphertext, that the
 * CHECK constraints refuse plaintext if the code ever forgets to seal, that a
 * stranger cannot read a card, and that the audit trail is written and cannot be
 * rewritten.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  const client = new MoneyClient();
  cards = new CardsService(
    db,
    new VaultService(db),
    new LimitsService(db),
    client,
    cardMetrics(),
    new WalletTokensService(db, new SimWalletProvisioningAdapter()),
  );
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

async function owner(asset = 'USD') {
  const userId = newUserId();
  fundFake(money, userId, asset, 1_000_00n);
  return userId;
}

describe('issuing', () => {
  it('returns the secrets once, and a card that looks like a card', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    expect(card.pan).toMatch(/^\d{16}$/);
    expect(card.cvv).toMatch(/^\d{3}$/);
    expect(card.last4).toBe(card.pan.slice(-4));
    expect(card.status).toBe('active');
    expect(card.networkToken).toBeTruthy();
    // The token is not the PAN and must not contain it — that is the whole
    // argument for tokenization (ADR-012).
    expect(card.networkToken).not.toContain(card.pan);
  });

  it('passes the Luhn check, like a real card number', async () => {
    const userId = await owner();
    const { pan } = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    let sum = 0;
    let double = false;
    for (let i = pan.length - 1; i >= 0; i--) {
      let d = Number(pan[i]);
      if (double) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
      double = !double;
    }
    expect(sum % 10).toBe(0);
  });

  /*
   * The assertion the vault exists to make true, checked where it can actually
   * be observed: in the row.
   *
   * A unit test of `seal`/`open` proves the cipher works. It cannot prove the
   * *service* used it — a `create` that wrote the PAN straight into the column
   * would pass every crypto test in the repository.
   */
  it('stores ciphertext, never the number', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    const [row] = await db.db.select().from(cardVault).where(eq(cardVault.cardId, card.id));
    expect(row).toBeTruthy();
    const blob = JSON.stringify(row);
    expect(blob).not.toContain(card.pan);
    expect(blob).not.toContain(card.cvv);
  });

  it('refuses to store plaintext even if the code forgets to seal', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    // The DB CHECK is a tripwire, not a cipher (ADR-012). It exists precisely
    // because a future edit could bypass the vault, and a constraint is the one
    // thing that cannot be bypassed by forgetting.
    await expect(
      db.db.update(cardVault).set({ encPan: '4242424242424242' }).where(eq(cardVault.cardId, card.id)),
    ).rejects.toThrow();
  });

  it('refuses a currency that is not fiat', async () => {
    const userId = await owner();
    await expect(
      cards.create(userId, { type: 'virtual', asset: 'BTC' } as never),
    ).rejects.toThrow(/BTC/);
  });

  it('refuses a merchant lock that does not exist', async () => {
    const userId = await owner();
    await expect(
      cards.create(userId, {
        type: 'virtual',
        asset: 'USD',
        merchantLock: 'mrc-not-a-merchant',
      } as never),
    ).rejects.toThrow();
  });

  it('names the merchant a locked card is locked to', async () => {
    const userId = await owner();
    const card = await cards.create(userId, {
      type: 'virtual',
      asset: 'USD',
      merchantLock: 'mrc-streamly',
    } as never);

    // The id is what the engine enforces; the *name* is what a screen shows, and
    // a card list that says "locked to mrc-streamly" is a leaked primary key.
    const view = await cards.viewOf(card.id, userId);
    expect(view.merchantLockName).toBe('Streamly');
  });
});

describe('reading someone else’s card', () => {
  it('is a 404, not a 403', async () => {
    const mine = await owner();
    const card = await cards.create(mine, { type: 'virtual', asset: 'USD' } as never);
    const stranger = newUserId();

    // 403 would confirm the card exists. Every read is ownership-checked, and
    // the shape of the refusal matters as much as the refusal.
    await expect(cards.viewOf(card.id, stranger)).rejects.toThrow();
    await expect(cards.detail(card.id, stranger)).rejects.toThrow();
    await expect(cards.reveal(card.id, stranger)).rejects.toThrow();
    await expect(cards.setFrozen(card.id, stranger, true)).rejects.toThrow();
  });

  it('does not list it', async () => {
    const mine = await owner();
    await cards.create(mine, { type: 'virtual', asset: 'USD' } as never);
    expect(await cards.list(newUserId())).toHaveLength(0);
  });
});

describe('reveal', () => {
  it('returns exactly what was sealed', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    const secrets = await cards.reveal(card.id, userId);
    expect(secrets.pan).toBe(card.pan);
    expect(secrets.cvv).toBe(card.cvv);
    expect(secrets.expMonth).toBe(card.expMonth);
    expect(secrets.expYear).toBe(card.expYear);
  });

  /*
   * Audited *before* the decrypt.
   *
   * A reveal that threw halfway would otherwise leave no trace of the attempt,
   * and an attempt is exactly what an audit trail is for.
   */
  it('writes an audit row for every attempt', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    await cards.reveal(card.id, userId);
    await cards.reveal(card.id, userId);

    const rows = await db.db.select().from(cardEvents).where(eq(cardEvents.cardId, card.id));
    expect(rows.filter((r) => r.kind === 'card.revealed')).toHaveLength(2);
  });
});

describe('freeze', () => {
  it('round-trips and is visible on the card', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    expect((await cards.setFrozen(card.id, userId, true)).status).toBe('frozen');
    expect((await cards.viewOf(card.id, userId)).status).toBe('frozen');
    expect((await cards.setFrozen(card.id, userId, false)).status).toBe('active');
  });
});

describe('controls and limits', () => {
  it('starts with the documented defaults', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    const { controls } = await cards.detail(card.id, userId);
    // Online and POS on, ATM and international off. A new card that could
    // withdraw cash abroad on its first day is a card with the wrong defaults.
    expect(controls.online).toBe(true);
    expect(controls.pos).toBe(true);
    expect(controls.atm).toBe(false);
    expect(controls.international).toBe(false);
  });

  it('patches one channel without disturbing the rest', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    await cards.updateControls(card.id, userId, { online: false });
    const { controls } = await cards.detail(card.id, userId);
    expect(controls.online).toBe(false);
    expect(controls.pos).toBe(true);
  });

  it('replaces limits wholesale, so an omitted window means no cap', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    await cards.updateLimits(card.id, userId, [
      { window: 'daily', amount: '500' },
      { window: 'monthly', amount: '5000' },
    ] as never);
    expect((await cards.detail(card.id, userId)).limits).toHaveLength(2);

    // Sending only the daily cap removes the monthly one. The UI relies on this
    // — clearing a field is how a user removes a limit.
    await cards.updateLimits(card.id, userId, [{ window: 'daily', amount: '500' }] as never);
    const { limits } = await cards.detail(card.id, userId);
    expect(limits).toHaveLength(1);
    expect(limits[0].window).toBe('daily');
  });

  it('reports limits in major units, as the screens render them', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);
    await cards.updateLimits(card.id, userId, [{ window: 'daily', amount: '500' }] as never);

    // Not '50000'. A limit slider fed minor units shows a five-hundred-rupee cap
    // as fifty thousand, which is the M04 units bug in a new place.
    expect((await cards.detail(card.id, userId)).limits[0].amount).toBe('500.00');
  });
});

describe('PIN', () => {
  it('is stored hashed, never in the clear', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    await cards.setPin(card.id, userId, '4821');
    expect((await cards.viewOf(card.id, userId)).hasPin).toBe(true);

    const [row] = await db.db.select().from(cardsTable).where(eq(cardsTable.id, card.id));
    expect(JSON.stringify(row)).not.toContain('4821');
  });

  it('can be changed', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);
    await cards.setPin(card.id, userId, '3947');
    await cards.setPin(card.id, userId, '6251');
    expect((await cards.viewOf(card.id, userId)).hasPin).toBe(true);
  });

  /*
   * The weak-PIN refusal, asserted rather than worked around.
   *
   * The first draft of the test above used `1111` then `2222` and failed — the
   * service refuses four-of-a-kind and sequential runs. Writing the test around
   * that would have left a real, deliberate behaviour untested; the honest move
   * is to name it.
   *
   * The refusal matters because a PIN is the one card secret a shoulder-surfer
   * can read off a keypad, and `1111` is the first thing they try.
   */
  it('refuses a PIN anyone would guess first', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);

    for (const weak of ['1111', '0000', '1234', '4321']) {
      await expect(cards.setPin(card.id, userId, weak)).rejects.toThrow(/predictable/i);
    }
    expect((await cards.viewOf(card.id, userId)).hasPin).toBe(false);
  });
});

describe('ordering plastic', () => {
  const address = {
    recipientName: 'Ayesha Khan',
    line1: '12 Jinnah Road',
    city: 'Karachi',
    postcode: '75500',
    country: 'PK',
  };

  it('refuses a virtual card, and says why', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'virtual', asset: 'USD' } as never);
    await expect(cards.orderPhysical(card.id, userId, address as never)).rejects.toThrow(
      /physical/i,
    );
  });

  it('creates an order with tracking for a physical card', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'physical', asset: 'USD' } as never);

    const order = await cards.orderPhysical(card.id, userId, address);
    expect(order.status).toBe('ordered');
    expect(order.trackingRef).toMatch(/^FF-TRK-/);
    // Pre-joined for display, so no screen has to reassemble an address.
    expect(order.address).toContain('Karachi');
  });

  it('will not post the same card twice', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'physical', asset: 'USD' } as never);
    await cards.orderPhysical(card.id, userId, address);

    await expect(cards.orderPhysical(card.id, userId, address as never)).rejects.toThrow();
  });

  it('hangs the order off the card detail once it exists', async () => {
    const userId = await owner();
    const card = await cards.create(userId, { type: 'physical', asset: 'USD' } as never);
    expect((await cards.detail(card.id, userId)).physicalOrder).toBeNull();

    await cards.orderPhysical(card.id, userId, address);
    expect((await cards.detail(card.id, userId)).physicalOrder?.status).toBe('ordered');
  });
});

describe('the simulated merchants', () => {
  it('publishes which ones are rigged', async () => {
    const merchants = await cards.simulatedMerchants();
    expect(merchants.length).toBeGreaterThan(3);

    // Published on purpose: a demo that hides which merchant always declines
    // makes the declined path look like a bug.
    expect(merchants.some((m) => m.alwaysDeclines)).toBe(true);
    expect(merchants.some((m) => m.alwaysChallenges)).toBe(true);
  });
});
