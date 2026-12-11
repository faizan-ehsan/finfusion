import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { firstValueFrom, take, toArray } from 'rxjs';
import { harness, newUserId, type Harness } from './harness.js';
import type { AuthUser } from '@finfusion/platform';

import { WalletController } from '../../wallets/wallet.controller.js';
import { AssetsController } from '../../assets/assets.controller.js';
import { FxController } from '../../fx/fx.controller.js';
import { LedgerController } from '../../ledger/ledger.controller.js';
import { LedgerHealthController } from '../../ledger/ledger-health.controller.js';
import { LedgerEventsController } from '../../ledger/ledger-events.controller.js';
import { LedgerInternalController } from '../../ledger/ledger-internal.controller.js';
import { FundingController } from '../../funding/funding.controller.js';
import { coa } from '../../ledger/coa.js';

/**
 * Controllers exercised directly rather than over HTTP.
 *
 * The interesting logic in these classes is not routing — Nest handles that —
 * it is the guards and coercions they perform before delegating: internal-key
 * checks, the mandatory Idempotency-Key, asset upper-casing, account-code
 * parsing, query parsing. Calling the methods reaches all of it without
 * standing up a server.
 */
let h: Harness;
let wallets: WalletController;
let assetsC: AssetsController;
let fxC: FxController;
let ledgerC: LedgerController;
let healthC: LedgerHealthController;
let eventsC: LedgerEventsController;
let internalC: LedgerInternalController;
let fundingC: FundingController;

const KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
const asUser = (sub: string): AuthUser => ({ sub });
const idem = (p: string) => `ctl-${p}-${Math.random().toString(36).slice(2)}`;

beforeAll(async () => {
  h = await harness();
  wallets = new WalletController(h.wallets);
  assetsC = new AssetsController(h.assets);
  fxC = new FxController(h.fx);
  ledgerC = new LedgerController(h.ledger, h.invariant);
  healthC = new LedgerHealthController(h.db, h.invariant);
  eventsC = new LedgerEventsController(h.events);
  internalC = new LedgerInternalController(h.ledger, h.invariant);
  fundingC = new FundingController(h.funding);
}, 60_000);
afterAll(async () => {
  await h.close();
});

/** Funds a user through the internal posting endpoint, exercising it too. */
async function fundViaInternal(userId: string, asset = 'USD', minor = '100000') {
  return internalC.postEntry(
    {
      type: 'demo_funding',
      postings: [
        { account: coa.demoTreasury(asset).code, direction: 'DR', amountMinor: minor },
        { account: coa.user(userId, asset).code, direction: 'CR', amountMinor: minor },
      ],
    },
    KEY,
    idem('fund'),
  );
}

describe('AssetsController', () => {
  it('lists the catalogue', async () => {
    const res = await assetsC.list();
    expect(res.data.length).toBeGreaterThanOrEqual(30);
  });
});

describe('WalletController', () => {
  it('lists, opens, sets primary, closes and reads history', async () => {
    const userId = newUserId();
    const user = asUser(userId);

    expect((await wallets.list(user)).data).toEqual([]);

    // Lower-case asset must be accepted and normalised.
    expect(await wallets.open(user, { asset: 'eur' })).toEqual({ status: 'open' });
    expect((await wallets.list(user)).data.find((w) => w.asset === 'EUR')).toBeTruthy();

    expect(await wallets.primary(user, { asset: 'eur' })).toEqual({ status: 'ok' });
    expect((await wallets.list(user)).data.find((w) => w.asset === 'EUR')!.isPrimary).toBe(true);

    expect(await wallets.close(user, 'eur')).toEqual({ status: 'closed' });
    expect((await wallets.list(user)).data.find((w) => w.asset === 'EUR')!.status).toBe('closed');

    expect((await wallets.history(user, 'usd')).data).toEqual([]);
  });

  it('parses the history limit and returns a cursor when more remain', async () => {
    const userId = newUserId();
    await fundViaInternal(userId, 'USD', '1000');
    await fundViaInternal(userId, 'USD', '2000');
    const page = await wallets.history(asUser(userId), 'USD', '1');
    expect(page.data.length).toBe(1);
    expect(page.meta.hasMore).toBe(true);
    expect(page.meta.nextCursor).toBeTruthy();
  });

  it('surfaces a refusal to close a funded wallet', async () => {
    const userId = newUserId();
    await fundViaInternal(userId);
    await expect(wallets.close(asUser(userId), 'USD')).rejects.toThrow(/zero/i);
  });
});

describe('FxController', () => {
  it('parses the pairs query and prices them', async () => {
    const res = await fxC.rates('usd-pkr,eur-usd, bogus ');
    expect(res.data.length).toBe(2);
  });

  it('defaults the rate board base to USD', async () => {
    expect((await fxC.rateBoard()).base).toBe('USD');
    expect((await fxC.rateBoard('eur')).base).toBe('EUR');
  });

  it('quotes and converts, and demands an Idempotency-Key', async () => {
    const userId = newUserId();
    await fundViaInternal(userId, 'USD', '100000');
    const user = asUser(userId);

    const quote = await fxC.quote(user, { fromAsset: 'usd', toAsset: 'pkr', amount: '10' });
    expect(quote.fromAsset).toBe('USD');

    // The guard throws synchronously, before any promise is returned.
    expect(() => fxC.convert(user, { quoteId: quote.id })).toThrow(/idempotency-key/i);
    expect(() => fxC.convert(user, { quoteId: quote.id }, 'short')).toThrow(/idempotency-key/i);

    const done = await fxC.convert(user, { quoteId: quote.id }, idem('conv'));
    expect(done.status).toBe('converted');
  });

  it('runs the alert CRUD surface', async () => {
    const user = asUser(newUserId());
    const created = await fxC.createAlert(user, {
      fromAsset: 'usd',
      toAsset: 'pkr',
      direction: 'above',
      thresholdRate: '300',
    });
    expect(created.fromAsset).toBe('USD');
    expect((await fxC.alerts(user)).data.length).toBe(1);
    await fxC.deleteAlert(user, created.id);
    expect((await fxC.alerts(user)).data).toEqual([]);
  });

  it('runs the auto-rule CRUD surface including the toggle', async () => {
    const user = asUser(newUserId());
    const rule = await fxC.createRule(user, {
      fromAsset: 'usd',
      toAsset: 'pkr',
      direction: 'above',
      thresholdRate: '300',
      amount: '25',
    });
    expect((await fxC.rules(user)).data.length).toBe(1);

    const patched = await fxC.patchRule(user, rule.id, { enabled: false });
    expect(patched.enabled).toBe(false);

    await fxC.deleteRule(user, rule.id);
    expect((await fxC.rules(user)).data).toEqual([]);
  });
});

describe('LedgerController', () => {
  it('lists entries, fetches one, reads a balance and reports the invariant', async () => {
    const userId = newUserId();
    const posted = await fundViaInternal(userId);

    const list = await ledgerC.list('5');
    expect(list.data.length).toBeGreaterThan(0);
    expect(list.meta).toHaveProperty('nextCursor');

    const filtered = await ledgerC.list('5', 'demo_funding');
    expect(filtered.data.every((e) => e.type === 'demo_funding')).toBe(true);

    const entry = await ledgerC.entry(posted.entryId);
    expect(entry.id).toBe(posted.entryId);

    const bal = await ledgerC.balance(coa.user(userId, 'USD').code);
    expect(bal.balanceMinor).toBe('100000');

    await h.invariant.run();
    expect(ledgerC.invariantStatus().ok).toBe(true);
  }, 60_000);

  it('defaults the entry limit to 20 and caps it at 100 (api-standards §4)', async () => {
    const defaulted = await ledgerC.list();
    expect(defaulted.data.length).toBeGreaterThan(0);
    expect(defaulted.data.length).toBeLessThanOrEqual(20);
    // An over-large limit is clamped, not rejected — clients shouldn't have to
    // know the cap to make a working request.
    expect((await ledgerC.list('5000')).data.length).toBeLessThanOrEqual(100);
  });

  it('rejects a nonsensical limit', async () => {
    await expect(ledgerC.list('-1')).rejects.toThrow(/positive integer/i);
    await expect(ledgerC.list('abc')).rejects.toThrow(/positive integer/i);
  });
});

describe('LedgerHealthController', () => {
  it('reports the invariant and table counts without auth', async () => {
    const res = await healthC.ledger();
    expect(res.invariant).toBeTruthy();
    expect(res.counts.assets).toBeGreaterThanOrEqual(30);
    expect(res.counts.entries).toBeGreaterThan(0);
  });
});

describe('LedgerEventsController', () => {
  it('streams only this user’s events and keeps the connection alive', async () => {
    const mine = newUserId();
    const theirs = newUserId();

    const collected = firstValueFrom(eventsC.stream(asUser(mine)).pipe(take(1), toArray()));

    // Another user's event must not appear on this stream.
    h.events.publish({
      topic: 'ledger.entry.posted',
      entryId: 'other',
      type: 'demo_funding',
      userIds: [theirs],
      assets: ['USD'],
      at: new Date().toISOString(),
    });
    h.events.publish({
      topic: 'ledger.entry.posted',
      entryId: 'mine',
      type: 'demo_funding',
      userIds: [mine],
      assets: ['USD'],
      at: new Date().toISOString(),
    });

    const [event] = await collected;
    expect(event.type).toBe('ledger.entry.posted');
    expect((event.data as { entryId: string }).entryId).toBe('mine');
  }, 30_000);
});

describe('LedgerInternalController', () => {
  it('rejects a wrong or missing internal key', async () => {
    const body = {
      type: 'demo_funding',
      postings: [
        { account: coa.demoTreasury('USD').code, direction: 'DR' as const, amountMinor: '100' },
        { account: coa.user(newUserId(), 'USD').code, direction: 'CR' as const, amountMinor: '100' },
      ],
    };
    await expect(internalC.postEntry(body, undefined, idem('k'))).rejects.toThrow(/internal key/i);
    await expect(internalC.postEntry(body, 'wrong', idem('k'))).rejects.toThrow(/internal key/i);
  });

  it('demands an Idempotency-Key of reasonable length', async () => {
    const body = {
      type: 'demo_funding',
      postings: [
        { account: coa.demoTreasury('USD').code, direction: 'DR' as const, amountMinor: '100' },
        { account: coa.user(newUserId(), 'USD').code, direction: 'CR' as const, amountMinor: '100' },
      ],
    };
    await expect(internalC.postEntry(body, KEY)).rejects.toThrow(/idempotency-key/i);
    await expect(internalC.postEntry(body, KEY, 'tiny')).rejects.toThrow(/idempotency-key/i);
  });

  it('rejects a malformed account code and a non-positive amount', async () => {
    const userId = newUserId();
    await expect(
      internalC.postEntry(
        {
          type: 'demo_funding',
          postings: [
            { account: 'NONSENSE', direction: 'DR', amountMinor: '10' },
            { account: coa.user(userId, 'USD').code, direction: 'CR', amountMinor: '10' },
          ],
        },
        KEY,
        idem('bad'),
      ),
    ).rejects.toThrow(/invalid account code/i);

    await expect(
      internalC.postEntry(
        {
          type: 'demo_funding',
          postings: [
            { account: coa.demoTreasury('USD').code, direction: 'DR', amountMinor: '0' },
            { account: coa.user(userId, 'USD').code, direction: 'CR', amountMinor: '0' },
          ],
        },
        KEY,
        idem('zero'),
      ),
    ).rejects.toThrow(/> 0/);
  });

  it('posts, returns the entry, and replays to the same entry', async () => {
    const userId = newUserId();
    const key = idem('replay');
    const body = {
      type: 'demo_funding',
      postings: [
        { account: coa.demoTreasury('USD').code, direction: 'DR' as const, amountMinor: '4200' },
        { account: coa.user(userId, 'USD').code, direction: 'CR' as const, amountMinor: '4200' },
      ],
    };
    const first = await internalC.postEntry(body, KEY, key);
    expect(first.replayed).toBe(false);
    expect(first.entry.postings.length).toBe(2);

    const second = await internalC.postEntry(body, KEY, key);
    expect(second.replayed).toBe(true);
    expect(second.entryId).toBe(first.entryId);
  });
});

describe('FundingController', () => {
  it('rejects a wrong internal key and funds with the right one', async () => {
    const userId = newUserId();
    await expect(fundingC.demo({ userId }, 'nope')).rejects.toThrow(/internal key/i);

    const res = await fundingC.demo({ userId }, KEY);
    expect(res.funded.length).toBeGreaterThanOrEqual(5);
  }, 60_000);
});
