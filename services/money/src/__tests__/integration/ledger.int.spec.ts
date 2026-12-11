import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness, newUserId, type Harness } from './harness.js';
import { coa } from '../../ledger/coa.js';
import { templates } from '../../ledger/templates.js';

/**
 * LedgerService against a real Postgres. Every assertion here is about a
 * property the database enforces, so mocking would prove nothing.
 */
let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 60_000);
afterAll(async () => {
  await h.close();
});

const idem = (p: string) => `int-${p}-${Math.random().toString(36).slice(2)}`;

/** Grants `amountMajor` of `asset` to a fresh user and returns their id. */
async function fundedUser(asset = 'USD', amountMinor = 1_000_000n): Promise<string> {
  const userId = newUserId();
  await h.ledger.postEntry(templates.demoFunding(userId, asset, amountMinor, idem('fund')));
  return userId;
}

describe('LedgerService — posting', () => {
  it('posts a balanced entry and moves the balance exactly', async () => {
    const userId = await fundedUser('USD', 1_000_000n);
    const bal = await h.ledger.accountBalance(coa.user(userId, 'USD').code);
    expect(bal).toBe(1_000_000n);
  });

  it('returns the same entry on idempotency replay, never a second one', async () => {
    const userId = newUserId();
    const key = idem('replay');
    const first = await h.ledger.postEntry(templates.demoFunding(userId, 'USD', 500_00n, key));
    const second = await h.ledger.postEntry(templates.demoFunding(userId, 'USD', 500_00n, key));

    expect(second.entryId).toBe(first.entryId);
    expect(second.replayed).toBe(true);
    // The decisive check: the money moved once, not twice.
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(500_00n);
  });

  it('refuses an unbalanced entry (I1)', async () => {
    const userId = newUserId();
    await expect(
      h.ledger.postEntry({
        type: 'demo_funding',
        idempotencyKey: idem('unbal'),
        postings: [
          { account: coa.demoTreasury('USD'), direction: 'DR', amountMinor: 100n },
          { account: coa.user(userId, 'USD'), direction: 'CR', amountMinor: 99n },
        ],
      }),
    ).rejects.toThrow(/unbalanced/i);
  });

  it('refuses a zero or negative posting amount (I2)', async () => {
    const userId = newUserId();
    for (const amount of [0n, -5n]) {
      await expect(
        h.ledger.postEntry({
          type: 'demo_funding',
          idempotencyKey: idem('zero'),
          postings: [
            { account: coa.demoTreasury('USD'), direction: 'DR', amountMinor: amount },
            { account: coa.user(userId, 'USD'), direction: 'CR', amountMinor: amount },
          ],
        }),
      ).rejects.toThrow();
    }
  });

  it('refuses an entry with fewer than two postings (I3)', async () => {
    await expect(
      h.ledger.postEntry({
        type: 'demo_funding',
        idempotencyKey: idem('single'),
        postings: [{ account: coa.demoTreasury('USD'), direction: 'DR', amountMinor: 100n }],
      }),
    ).rejects.toThrow();
  });

  it('refuses to overdraw a user account (I4) and leaves the balance untouched', async () => {
    const userId = await fundedUser('USD', 100_00n);
    await expect(
      h.ledger.postEntry(
        templates.p2pTransfer(userId, newUserId(), 'USD', 500_00n, 0n, idem('over')),
      ),
    ).rejects.toThrow(/insufficient/i);
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(100_00n);
  });

  it('balances per asset, not across assets', async () => {
    // A cross-asset entry can only "balance" by adding USD to PKR, which is
    // meaningless — the per-asset rule is what makes I1 sound.
    const userId = newUserId();
    await expect(
      h.ledger.postEntry({
        type: 'fx_convert_out',
        idempotencyKey: idem('cross'),
        postings: [
          { account: coa.demoTreasury('USD'), direction: 'DR', amountMinor: 100n },
          { account: coa.user(userId, 'PKR'), direction: 'CR', amountMinor: 100n },
        ],
      }),
    ).rejects.toThrow(/unbalanced/i);
  });
});

describe('LedgerService — reads', () => {
  it('returns an entry with its postings', async () => {
    const userId = newUserId();
    const { entryId } = await h.ledger.postEntry(
      templates.demoFunding(userId, 'USD', 250_00n, idem('read')),
    );
    const entry = await h.ledger.getEntry(entryId);
    expect(entry).toBeTruthy();
    expect(entry.postings.length).toBe(2);
    const sum = entry.postings.reduce(
      (acc, p) => acc + (p.direction === 'DR' ? 1n : -1n) * BigInt(p.amountMinor),
      0n,
    );
    expect(sum).toBe(0n);
  });

  it('lists recent entries and can filter by type, in the standard page envelope', async () => {
    await fundedUser('USD', 10_00n);
    const all = await h.ledger.listEntries(5);
    expect(all.data.length).toBeGreaterThan(0);
    expect(all.meta).toHaveProperty('hasMore');
    expect(all.meta).toHaveProperty('nextCursor');

    const funding = await h.ledger.listEntries(5, 'demo_funding');
    expect(funding.data.every((e) => e.type === 'demo_funding')).toBe(true);
  });

  it('pages backwards through entries with a cursor, never repeating a row', async () => {
    for (let i = 0; i < 5; i++) await fundedUser('USD', 1_00n);

    const first = await h.ledger.listEntries(3);
    expect(first.data.length).toBe(3);
    expect(first.meta.hasMore).toBe(true);
    expect(first.meta.nextCursor).toBeTruthy();

    const second = await h.ledger.listEntries(3, undefined, first.meta.nextCursor!);
    const firstIds = new Set(first.data.map((e) => e.id));
    // The decisive property: a second page must not re-serve a first-page row.
    expect(second.data.some((e) => firstIds.has(e.id))).toBe(false);
  });

  it('rejects a malformed cursor rather than silently ignoring it', async () => {
    await expect(h.ledger.listEntries(5, undefined, '!!!not-base64!!!')).rejects.toThrow();
  });

  it('reports a zero balance for an account that has never been posted to', async () => {
    expect(await h.ledger.accountBalance(coa.user(newUserId(), 'USD').code)).toBe(0n);
  });
});

describe('LedgerService — active wallets (the monthly statement run)', () => {
  it('names each wallet that moved in the window once, and pages by account code', { timeout: 30_000 }, async () => {
    const from = new Date(Date.now() - 1000);
    const a = await fundedUser('USD', 10_00n);
    const b = await fundedUser('USD', 10_00n);
    await h.ledger.postEntry(templates.demoFunding(a, 'USD', 5_00n, idem('again')));
    const to = new Date(Date.now() + 1000);

    const all: Array<{ userId: string; asset: string }> = [];
    let after: string | null = null;
    for (let i = 0; i < 100; i++) {
      // Two per page, so the keyset is exercised even when only these two moved.
      const page = await h.ledger.activeWallets(from, to, after, 2);
      all.push(...page.data);
      if (!page.meta.hasMore) break;
      after = page.meta.nextCursor;
    }
    const mine = all.filter((w) => w.userId === a || w.userId === b);
    expect(mine).toHaveLength(2);
    expect(mine.every((w) => w.asset === 'USD')).toBe(true);
    // A window before anything moved names neither.
    const before = await h.ledger.activeWallets(new Date(from.getTime() - 60_000), from, null, 200);
    expect(before.data.some((w) => w.userId === a || w.userId === b)).toBe(false);
  });
});

describe('LedgerService — concurrency', () => {
  it('serializes concurrent debits on one hot account with no lost updates', async () => {
    const userId = await fundedUser('USD', 1_000_00n); // $1,000
    const transfers = 20;

    const results = await Promise.allSettled(
      Array.from({ length: transfers }, (_, i) =>
        h.ledger.postEntry(
          templates.p2pTransfer(userId, newUserId(), 'USD', 1_00n, 0n, idem(`conc-${i}`)),
        ),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(transfers);

    // Exactness is the whole point: any lost update shows up here immediately.
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(
      1_000_00n - BigInt(transfers) * 1_00n,
    );
  }, 60_000);

  it('lets exactly one of N concurrent replays of the same key win', async () => {
    const userId = newUserId();
    const key = idem('race');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        h.ledger.postEntry(templates.demoFunding(userId, 'USD', 42_00n, key)),
      ),
    );
    const ids = new Set(results.map((r) => r.entryId));
    expect(ids.size).toBe(1);
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(42_00n);
  }, 30_000);

  it('stops a concurrent overdraw rather than letting both succeed', async () => {
    const userId = await fundedUser('USD', 100_00n);
    const results = await Promise.allSettled([
      h.ledger.postEntry(templates.p2pTransfer(userId, newUserId(), 'USD', 100_00n, 0n, idem('d1'))),
      h.ledger.postEntry(templates.p2pTransfer(userId, newUserId(), 'USD', 100_00n, 0n, idem('d2'))),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(0n);
  }, 30_000);
});

describe('LedgerService — append-only enforcement', () => {
  it('rejects UPDATE and DELETE on postings and entries at the database level', async () => {
    const userId = newUserId();
    const { entryId } = await h.ledger.postEntry(
      templates.demoFunding(userId, 'USD', 10_00n, idem('immutable')),
    );
    const { sql } = await import('drizzle-orm');
    // I7: immutability is a database guarantee, not an application convention —
    // so it must hold even for a direct SQL statement bypassing the service.
    await expect(
      h.db.db.execute(sql`UPDATE money.postings SET amount_minor = 1 WHERE entry_id = ${entryId}`),
    ).rejects.toThrow();
    await expect(
      h.db.db.execute(sql`DELETE FROM money.journal_entries WHERE id = ${entryId}`),
    ).rejects.toThrow();
  });
});

describe('InvariantService', () => {
  it('reports zero drift across the whole ledger', async () => {
    await fundedUser('USD', 77_00n);
    await h.invariant.run();
    expect(h.invariant.lastResult.ok).toBe(true);
    expect(h.invariant.lastResult.drift).toEqual([]);
    expect(h.invariant.lastResult.checkedAt).not.toBe(new Date(0).toISOString());
  }, 30_000);
});
