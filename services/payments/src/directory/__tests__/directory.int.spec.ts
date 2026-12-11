import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { P2pService, type SendContext } from '../../p2p/p2p.service.js';
import { DirectoryService } from '../directory.service.js';
import {
  closePaymentsDb,
  fundFake,
  newUserId,
  paymentsMetrics,
  paymentsDb,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;

function services() {
  const moneyClient = new MoneyClient();
  const profileClient = new ProfileClient();
  const metrics = paymentsMetrics();
  const risk = new RiskService(db, moneyClient, metrics);
  return {
    p2p: new P2pService(db, moneyClient, profileClient, risk, metrics),
    directory: new DirectoryService(db, profileClient),
  };
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.P2P_FEE_BPS = '0';
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '100';
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

let seq = 0;
const key = (p: string) => `dir-${p}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

function user(fund = 10_000_00n) {
  const id = newUserId();
  const tag = `d${Math.random().toString(36).slice(2, 10)}`;
  profile.handles.set(`@${tag}`, id);
  profile.names.set(id, `User ${tag}`);
  fundFake(money, id, 'USD', fund);
  return { id, tag, handle: `@${tag}` };
}

const ctx = (userId: string): SendContext => ({
  userId,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key('send'),
});

describe('Recents', () => {
  it('lists counterparties most recently transacted with first', async () => {
    const { p2p, directory } = services();
    const me = user();
    const first = user();
    const second = user();

    await p2p.send(ctx(me.id), { to: first.handle, asset: 'USD', amount: '1.00' });
    await p2p.send(ctx(me.id), { to: second.handle, asset: 'USD', amount: '2.00' });

    const recents = (await directory.recents(me.id, 20)).data;
    expect(recents.map((r) => r.userId)).toEqual([second.id, first.id]);
    expect(recents[0]?.displayName).toBe(`User ${second.tag}`);
  });

  it('counts people who paid me, not only people I paid', async () => {
    const { p2p, directory } = services();
    const me = user();
    const payer = user();

    await p2p.send(ctx(payer.id), { to: me.handle, asset: 'USD', amount: '3.00' });

    const recents = (await directory.recents(me.id, 20)).data;
    const entry = recents.find((r) => r.userId === payer.id);
    expect(entry?.direction).toBe('received');
    expect(entry?.count).toBe(1);
  });

  it('marks a two-way relationship as both', async () => {
    const { p2p, directory } = services();
    const me = user();
    const friend = user();

    await p2p.send(ctx(me.id), { to: friend.handle, asset: 'USD', amount: '1.00' });
    await p2p.send(ctx(friend.id), { to: me.handle, asset: 'USD', amount: '2.00' });

    const entry = (await directory.recents(me.id, 20)).data.find((r) => r.userId === friend.id);
    expect(entry?.direction).toBe('both');
    expect(entry?.count).toBe(2);
  });

  it('collapses many payments to one person into a single entry', async () => {
    const { p2p, directory } = services();
    const me = user();
    const friend = user();

    for (const amount of ['1.00', '2.00', '3.00']) {
      await p2p.send(ctx(me.id), { to: friend.handle, asset: 'USD', amount });
    }

    const entries = (await directory.recents(me.id, 20)).data.filter((r) => r.userId === friend.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.count).toBe(3);
  });

  it('ignores failed payments — a send that did not happen says nothing', async () => {
    const { p2p, directory } = services();
    const me = user(1_00n);
    const stranger = user();

    await expect(
      p2p.send(ctx(me.id), { to: stranger.handle, asset: 'USD', amount: '500.00' }),
    ).rejects.toThrow();

    // Offering someone you *tried* and failed to pay is a quiet way to repeat
    // a mistake.
    const recents = (await directory.recents(me.id, 20)).data;
    expect(recents.some((r) => r.userId === stranger.id)).toBe(false);
  });

  it('is empty for someone who has never transacted', async () => {
    const { directory } = services();
    expect((await directory.recents(newUserId(), 20)).data).toEqual([]);
  });

  it('honours the limit', async () => {
    const { p2p, directory } = services();
    const me = user();
    for (let i = 0; i < 4; i++) {
      await p2p.send(ctx(me.id), { to: user().handle, asset: 'USD', amount: '1.00' });
    }
    expect((await directory.recents(me.id, 2)).data).toHaveLength(2);
  });
});

describe('Favorites', () => {
  it('resolves starred contacts and keeps the user’s own label for them', async () => {
    const { directory } = services();
    const me = user();
    const mum = user();

    profile.contacts.set(me.id, [
      { id: randomUUID(), name: 'Mum', tag: mum.tag, email: null, phone: null, favorite: true },
    ]);

    const favorites = (await directory.favorites(me.id, 20)).data;
    expect(favorites).toHaveLength(1);
    // The user chose to save them as "Mum"; overriding that with a legal name
    // would be a worse answer.
    expect(favorites[0]).toMatchObject({ userId: mum.id, displayName: 'Mum', favorite: true });
    expect(favorites[0]?.lastAt).toBeNull();
    expect(favorites[0]?.count).toBe(0);
  });

  it('attaches payment history to a favourite who has been paid', async () => {
    const { p2p, directory } = services();
    const me = user();
    const friend = user();

    profile.contacts.set(me.id, [
      { id: randomUUID(), name: 'Ali', tag: friend.tag, email: null, phone: null, favorite: true },
    ]);
    await p2p.send(ctx(me.id), { to: friend.handle, asset: 'USD', amount: '4.00' });

    const [fav] = (await directory.favorites(me.id, 20)).data;
    expect(fav?.count).toBe(1);
    expect(fav?.direction).toBe('sent');
    expect(fav?.lastAt).not.toBeNull();
  });

  it('leaves out contacts that are not starred', async () => {
    const { directory } = services();
    const me = user();
    const other = user();
    profile.contacts.set(me.id, [
      { id: randomUUID(), name: 'Not starred', tag: other.tag, email: null, phone: null, favorite: false },
    ]);
    expect((await directory.favorites(me.id, 20)).data).toEqual([]);
  });

  it('drops a contact whose handle no longer resolves', async () => {
    const { directory } = services();
    const me = user();
    profile.contacts.set(me.id, [
      { id: randomUUID(), name: 'Gone', tag: 'nobody_here_now', email: null, phone: null, favorite: true },
    ]);
    // Offering a recipient who cannot receive money is worse than a shorter list.
    expect((await directory.favorites(me.id, 20)).data).toEqual([]);
  });

  it('returns nothing rather than failing when the address book is unreachable', async () => {
    const me = user();
    const previous = process.env.USER_PROFILE_SERVICE_URL;
    process.env.USER_PROFILE_SERVICE_URL = 'http://127.0.0.1:1';
    try {
      const { directory } = services();
      // A recipient picker missing its shortcuts is degraded, not broken.
      expect((await directory.favorites(me.id, 20)).data).toEqual([]);
    } finally {
      process.env.USER_PROFILE_SERVICE_URL = previous;
    }
  });
});
