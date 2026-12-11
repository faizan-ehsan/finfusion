import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness, newUserId, type Harness } from './harness.js';
import { templates } from '../../ledger/templates.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 60_000);
afterAll(async () => {
  await h.close();
});

const idem = (p: string) => `wal-${p}-${Math.random().toString(36).slice(2)}`;

async function fund(userId: string, asset: string, amountMinor: bigint) {
  await h.ledger.postEntry(templates.demoFunding(userId, asset, amountMinor, idem('fund')));
}

describe('WalletService — listing and balances', () => {
  it('reports a funded asset even before a wallet row exists', async () => {
    // Demo funding credits the ledger directly; the wallet list must still show
    // the money rather than hiding it behind a missing row.
    const userId = newUserId();
    await fund(userId, 'USD', 1_234_56n);
    const list = await h.wallets.list(userId);
    const usd = list.find((w) => w.asset === 'USD');
    expect(usd).toBeTruthy();
    expect(usd!.available).toBe('1234.56');
    expect(usd!.availableMinor).toBe('123456');
  });

  it('renders each asset at its own scale', async () => {
    const userId = newUserId();
    await fund(userId, 'BTC', 50_000_000n); // 0.5 BTC at scale 8
    await fund(userId, 'JPY', 1_500n); // zero-decimal
    const list = await h.wallets.list(userId);
    expect(list.find((w) => w.asset === 'BTC')!.available).toBe('0.50000000');
    expect(list.find((w) => w.asset === 'JPY')!.available).toBe('1500');
  });

  it('returns an empty list for a user with no money and no wallets', async () => {
    expect(await h.wallets.list(newUserId())).toEqual([]);
  });

  it('splits available, held and pending', async () => {
    const userId = newUserId();
    await fund(userId, 'USD', 100_00n);
    await h.ledger.postEntry(templates.hold(userId, 'USD', 30_00n, idem('hold')));
    const usd = (await h.wallets.list(userId)).find((w) => w.asset === 'USD')!;
    expect(usd.available).toBe('70.00');
    expect(usd.held).toBe('30.00');
  });

  it('releases a hold back to available', async () => {
    const userId = newUserId();
    await fund(userId, 'USD', 100_00n);
    await h.ledger.postEntry(templates.hold(userId, 'USD', 40_00n, idem('h')));
    await h.ledger.postEntry(templates.release(userId, 'USD', 40_00n, idem('r')));
    const usd = (await h.wallets.list(userId)).find((w) => w.asset === 'USD')!;
    expect(usd.available).toBe('100.00');
    expect(usd.held).toBe('0.00');
  });
});

describe('WalletService — lifecycle', () => {
  it('opens a wallet for a valid asset', async () => {
    const userId = newUserId();
    await h.wallets.open(userId, 'EUR');
    expect((await h.wallets.list(userId)).find((w) => w.asset === 'EUR')?.status).toBe('open');
  });

  it('refuses to open an unknown asset', async () => {
    await expect(h.wallets.open(newUserId(), 'NOPE')).rejects.toThrow(/unknown or disabled/i);
  });

  it('opening twice is idempotent', async () => {
    const userId = newUserId();
    await h.wallets.open(userId, 'GBP');
    await h.wallets.open(userId, 'GBP');
    expect((await h.wallets.list(userId)).filter((w) => w.asset === 'GBP').length).toBe(1);
  });

  it('closes an empty wallet and can reopen it', async () => {
    const userId = newUserId();
    await h.wallets.open(userId, 'AED');
    await h.wallets.close(userId, 'AED');
    expect((await h.wallets.list(userId)).find((w) => w.asset === 'AED')!.status).toBe('closed');
    await h.wallets.open(userId, 'AED');
    expect((await h.wallets.list(userId)).find((w) => w.asset === 'AED')!.status).toBe('open');
  });

  it('refuses to close a wallet holding money', async () => {
    const userId = newUserId();
    await fund(userId, 'USD', 5_00n);
    await expect(h.wallets.close(userId, 'USD')).rejects.toThrow(/zero/i);
  });

  it('refuses to close a wallet that does not exist', async () => {
    await expect(h.wallets.close(newUserId(), 'CAD')).rejects.toThrow(/not found/i);
  });

  it('keeps exactly one primary wallet as the choice moves', async () => {
    const userId = newUserId();
    await h.wallets.setPrimary(userId, 'USD');
    await h.wallets.setPrimary(userId, 'EUR');
    const primaries = (await h.wallets.list(userId)).filter((w) => w.isPrimary);
    expect(primaries.map((w) => w.asset)).toEqual(['EUR']);
  });

  it('clears the primary flag when that wallet is closed', async () => {
    const userId = newUserId();
    await h.wallets.setPrimary(userId, 'SGD');
    await h.wallets.close(userId, 'SGD');
    const sgd = (await h.wallets.list(userId)).find((w) => w.asset === 'SGD')!;
    expect(sgd.isPrimary).toBe(false);
  });

  it('sorts the primary wallet first', async () => {
    const userId = newUserId();
    await fund(userId, 'USD', 1_00n);
    await h.wallets.setPrimary(userId, 'ZAR');
    expect((await h.wallets.list(userId))[0].asset).toBe('ZAR'); // service returns a plain array
  });
});

describe('WalletService — history', () => {
  it('returns postings for the asset, newest first', async () => {
    const userId = newUserId();
    await fund(userId, 'USD', 10_00n);
    await fund(userId, 'USD', 20_00n);
    const { data } = await h.wallets.history(userId, 'USD');
    expect(data.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < data.length; i++) {
      expect(new Date(data[i - 1].createdAt as string).getTime()).toBeGreaterThanOrEqual(
        new Date(data[i].createdAt as string).getTime(),
      );
    }
  });

  it('does not leak another asset into the history', async () => {
    const userId = newUserId();
    await fund(userId, 'USD', 10_00n);
    await fund(userId, 'EUR', 10_00n);
    const { data } = await h.wallets.history(userId, 'EUR');
    expect(data.every((r) => r.type === 'demo_funding')).toBe(true);
    expect(data.length).toBe(1);
  });

  it('respects the limit and reports hasMore', async () => {
    const userId = newUserId();
    for (let i = 0; i < 4; i++) await fund(userId, 'USD', 1_00n);
    const page = await h.wallets.history(userId, 'USD', 2);
    expect(page.data.length).toBe(2);
    expect(page.meta.hasMore).toBe(true);
    expect(page.meta.nextCursor).toBeTruthy();
  });

  it('pages through history with a cursor without repeating a row', async () => {
    const userId = newUserId();
    for (let i = 0; i < 4; i++) await fund(userId, 'USD', 1_00n);
    const first = await h.wallets.history(userId, 'USD', 2);
    const second = await h.wallets.history(userId, 'USD', 2, first.meta.nextCursor!);
    const firstIds = new Set(first.data.map((r) => r.id));
    expect(second.data.some((r) => firstIds.has(r.id))).toBe(false);
  });

  it('returns an empty page for an untouched asset', async () => {
    const page = await h.wallets.history(newUserId(), 'USD');
    expect(page.data).toEqual([]);
    expect(page.meta).toEqual({ nextCursor: null, hasMore: false });
  });
});
