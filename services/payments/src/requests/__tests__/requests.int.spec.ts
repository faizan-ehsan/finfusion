import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, eventEnvelopeSchema, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { P2pService, type SendContext } from '../../p2p/p2p.service.js';
import { RequestsService } from '../requests.service.js';
import { outbox, paymentRequestItems, paymentRequests, payments } from '../../db/schema.js';
import {
  closePaymentsDb,
  fakeBalance,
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
  const p2p = new P2pService(db, moneyClient, profileClient, risk, metrics);
  return { requests: new RequestsService(db, moneyClient, profileClient, p2p), p2p };
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.P2P_FEE_BPS = '0';
  process.env.STEP_UP_USD_THRESHOLD = '1000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '50';
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

beforeEach(() => {
  money.ledger.failNext.count = 0;
});

let seq = 0;
const key = (p: string) => `req-${p}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

/** A registered, funded user with an @tag. */
function user(fundMinor = 1_000_00n, asset = 'USD') {
  const id = newUserId();
  const tag = `u${Math.random().toString(36).slice(2, 10)}`;
  profile.handles.set(`@${tag}`, id);
  profile.names.set(id, `User ${tag}`);
  fundFake(money, id, asset, fundMinor);
  return { id, tag, handle: `@${tag}` };
}

const ctx = (userId: string, over: Partial<SendContext> = {}): SendContext => ({
  userId,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key('ctx'),
  ...over,
});

describe('Request money', () => {
  it('asks each person for the stated amount and totals them', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const b = user();

    const view = await requests.createRequest(me.id, key('single'), {
      from: [a.handle, b.handle],
      asset: 'USD',
      amount: '20.00',
      note: 'Concert tickets',
    });

    expect(view.kind).toBe('single');
    expect(view.status).toBe('pending');
    expect(view.total).toBe('40.00'); // 20 each, two people
    expect(view.items).toHaveLength(2);
    expect(view.items.every((i) => i.amount === '20.00')).toBe(true);
    expect(view.paidTotal).toBe('0.00');
    expect(view.note).toBe('Concert tickets');
  });

  it('refuses to let you request money from yourself', async () => {
    const { requests } = services();
    const me = user();
    await expect(
      requests.createRequest(me.id, key('self'), {
        from: [me.handle],
        asset: 'USD',
        amount: '5.00',
      }),
    ).rejects.toThrow(/from yourself/i);
  });

  it('refuses the same person listed twice under two handles', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    // Same user, reachable two ways — the detail screen would show them twice
    // and the progress bar would double-count.
    profile.handles.set(`${a.tag}@example.com`, a.id);

    await expect(
      requests.createRequest(me.id, key('dupe'), {
        from: [a.handle, `${a.tag}@example.com`],
        asset: 'USD',
        amount: '5.00',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('replays an identical request and rejects a changed one', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const k = key('idem');
    const body = { from: [a.handle], asset: 'USD', amount: '7.00' };

    const first = await requests.createRequest(me.id, k, body);
    const replay = await requests.createRequest(me.id, k, body);
    expect(replay.id).toBe(first.id);

    await expect(
      requests.createRequest(me.id, k, { ...body, amount: '8.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });

    const rows = await db.db
      .select()
      .from(paymentRequests)
      .where(
        and(eq(paymentRequests.requesterUserId, me.id), eq(paymentRequests.idempotencyKey, k)),
      );
    expect(rows).toHaveLength(1);
  });
});

describe('Split bills', () => {
  it('derives shares that add back up to the bill exactly', async () => {
    const { requests } = services();
    const me = user();
    const [a, b, c] = [user(), user(), user()];

    const view = await requests.createSplit(me.id, key('split'), {
      total: '10.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: a.handle }, { from: b.handle }, { from: c.handle }],
      note: 'Dinner',
    });

    expect(view.kind).toBe('split');
    expect(view.splitMethod).toBe('even');
    expect(view.total).toBe('10.00');
    // 3.34 + 3.33 + 3.33 — never 3.33 × 3, which loses a cent.
    expect(view.items.map((i) => i.amount)).toEqual(['3.34', '3.33', '3.33']);
    const sum = view.items.reduce((s, i) => s + Math.round(Number(i.amount) * 100), 0);
    expect(sum).toBe(1000);
  });

  it('accepts custom amounts that add up, and refuses ones that do not', async () => {
    const { requests } = services();
    const me = user();
    const [a, b] = [user(), user()];

    const ok = await requests.createSplit(me.id, key('custom'), {
      total: '50.00',
      asset: 'USD',
      method: 'custom',
      participants: [
        { from: a.handle, amount: '30.00' },
        { from: b.handle, amount: '20.00' },
      ],
    });
    expect(ok.items.map((i) => i.amount)).toEqual(['30.00', '20.00']);

    await expect(
      requests.createSplit(me.id, key('custom-bad'), {
        total: '50.00',
        asset: 'USD',
        method: 'custom',
        participants: [
          { from: a.handle, amount: '30.00' },
          { from: b.handle, amount: '19.99' },
        ],
      }),
    ).rejects.toThrow(/add up to/i);
  });

  it('weights a couple as two shares', async () => {
    const { requests } = services();
    const me = user();
    const [a, b] = [user(), user()];

    const view = await requests.createSplit(me.id, key('shares'), {
      total: '90.00',
      asset: 'USD',
      method: 'shares',
      participants: [
        { from: a.handle, shares: 2 },
        { from: b.handle, shares: 1 },
      ],
    });
    expect(view.items.map((i) => i.amount)).toEqual(['60.00', '30.00']);
  });

  it('counts the organiser in the division but does not bill them', async () => {
    const { requests } = services();
    const me = user();
    const [a, b, c] = [user(), user(), user()];

    const view = await requests.createSplit(me.id, key('inc'), {
      total: '400.00',
      asset: 'USD',
      participants: [{ from: a.handle }, { from: b.handle }, { from: c.handle }],
      includeMe: true,
    });

    // Four shares of 100, three requests. Not three shares of 133.33.
    expect(view.items).toHaveLength(3);
    expect(view.items.map((i) => i.amount)).toEqual(['100.00', '100.00', '100.00']);
    // The stored total is what is owed *to* the organiser, not the bill —
    // otherwise a fully settled split would show as 75% paid.
    expect(view.total).toBe('300.00');
  });

  it('gives the stray minor unit to the organiser, not to a friend', async () => {
    const { requests } = services();
    const me = user();
    const [a, b] = [user(), user()];

    // 10.00 three ways is 3.34 + 3.33 + 3.33. The organiser takes the 3.34.
    const view = await requests.createSplit(me.id, key('penny'), {
      total: '10.00',
      asset: 'USD',
      participants: [{ from: a.handle }, { from: b.handle }],
      includeMe: true,
    });
    expect(view.items.map((i) => i.amount)).toEqual(['3.33', '3.33']);
    expect(view.total).toBe('6.66');
  });

  it('ignores includeMe on a custom split, where every share was typed', async () => {
    const { requests } = services();
    const me = user();
    const [a, b] = [user(), user()];

    const view = await requests.createSplit(me.id, key('custom-inc'), {
      total: '50.00',
      asset: 'USD',
      method: 'custom',
      participants: [
        { from: a.handle, amount: '30.00' },
        { from: b.handle, amount: '20.00' },
      ],
      includeMe: true,
    });
    // The organiser's own share, if any, is already absent from these numbers.
    // Adding a phantom participant would make them stop summing to the total.
    expect(view.items.map((i) => i.amount)).toEqual(['30.00', '20.00']);
  });

  it('divides among the participants alone when includeMe is not asked for', async () => {
    const { requests } = services();
    const me = user();
    const [a, b] = [user(), user()];

    const view = await requests.createSplit(me.id, key('default'), {
      total: '50.00',
      asset: 'USD',
      participants: [{ from: a.handle }, { from: b.handle }],
    });
    expect(view.items.map((i) => i.amount)).toEqual(['25.00', '25.00']);
  });

  it('records the method, so the detail screen can explain the odd cent', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const view = await requests.createSplit(me.id, key('method'), {
      total: '1.00',
      asset: 'USD',
      participants: [{ from: a.handle }],
    });
    expect(view.splitMethod).toBe('even');
  });
});

describe('Settling a request', () => {
  it('moves real money and advances the request through partial to completed', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const b = user(500_00n);

    const request = await requests.createSplit(me.id, key('settle'), {
      total: '100.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: a.handle }, { from: b.handle }],
    });

    const first = await requests.pay(ctx(a.id), request.id);
    expect(first.payment.status).toBe('settled');
    expect(first.request.status).toBe('partial');
    expect(first.request.paidTotal).toBe('50.00');
    expect(fakeBalance(money, a.id, 'USD')).toBe(500_00n - 50_00n);
    expect(fakeBalance(money, me.id, 'USD')).toBe(1_000_00n + 50_00n);

    const second = await requests.pay(ctx(b.id), request.id);
    expect(second.request.status).toBe('completed');
    expect(second.request.paidTotal).toBe('100.00');
    expect(fakeBalance(money, me.id, 'USD')).toBe(1_000_00n + 100_00n);
  });

  it('settles once when the pay button is tapped twice', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);

    const request = await requests.createRequest(me.id, key('double'), {
      from: [a.handle],
      asset: 'USD',
      amount: '25.00',
    });

    const [first, second] = await Promise.all([
      requests.pay(ctx(a.id), request.id),
      requests.pay(ctx(a.id), request.id),
    ]);

    expect(second.payment.id).toBe(first.payment.id);
    expect(fakeBalance(money, a.id, 'USD')).toBe(500_00n - 25_00n);

    const rows = await db.db
      .select()
      .from(payments)
      .where(and(eq(payments.fromUserId, a.id), eq(payments.toUserId, me.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('request');
  });

  it('does not let one participant pay another participant’s share', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const stranger = user();

    const request = await requests.createRequest(me.id, key('other'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    await expect(requests.pay(ctx(stranger.id), request.id)).rejects.toThrow(/not asked to pay/i);
  });

  it('leaves the item unpaid when the ledger cannot settle it', async () => {
    const { requests } = services();
    const me = user();
    const a = user(1_00n); // not enough

    const request = await requests.createRequest(me.id, key('poor'), {
      from: [a.handle],
      asset: 'USD',
      amount: '50.00',
    });

    await expect(requests.pay(ctx(a.id), request.id)).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_FUNDS,
    });

    // The organiser must keep chasing someone whose payment failed.
    const after = await requests.view(me.id, request.id);
    expect(after.status).toBe('pending');
    expect(after.items[0]?.status).toBe('pending');
    expect(after.paidTotal).toBe('0.00');
  });

  it('still demands step-up for a first payment to the requester', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);

    const request = await requests.createRequest(me.id, key('stepup'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    // Being asked for money is not evidence that paying is safe — an
    // unsolicited request is exactly how this would be abused.
    await expect(requests.pay(ctx(a.id, { hasStepUp: false }), request.id)).rejects.toMatchObject({
      code: ErrorCode.STEP_UP_REQUIRED,
    });
  });
});

describe('Declining and cancelling', () => {
  it('marks a declined share and completes the request when the rest have paid', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const b = user(500_00n);

    const request = await requests.createSplit(me.id, key('decline'), {
      total: '20.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: a.handle }, { from: b.handle }],
    });

    await requests.pay(ctx(a.id), request.id);
    const after = await requests.decline(b.id, request.id);

    expect(after.items.find((i) => i.payeeUserId === b.id)?.status).toBe('declined');
    // Nothing is outstanding any more, so the request is closed rather than
    // sitting on the organiser's list forever.
    expect(after.status).toBe('completed');
  });

  it('refuses to decline a share already paid', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const request = await requests.createRequest(me.id, key('paid-decline'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });
    await requests.pay(ctx(a.id), request.id);
    await expect(requests.decline(a.id, request.id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it('cancels outstanding shares but leaves paid ones paid', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const b = user(500_00n);

    const request = await requests.createSplit(me.id, key('cancel'), {
      total: '40.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: a.handle }, { from: b.handle }],
    });
    await requests.pay(ctx(a.id), request.id);

    const cancelled = await requests.cancel(me.id, request.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.items.find((i) => i.payeeUserId === a.id)?.status).toBe('paid');
    expect(cancelled.items.find((i) => i.payeeUserId === b.id)?.status).toBe('cancelled');
    // Cancelling cannot un-move money that already moved.
    expect(cancelled.paidTotal).toBe('20.00');
  });

  it('lets only the requester cancel', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const request = await requests.createRequest(me.id, key('cancel-auth'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });
    await expect(requests.cancel(a.id, request.id)).rejects.toThrow(/Only the requester/i);
  });

  it('refuses to pay a cancelled request', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const request = await requests.createRequest(me.id, key('pay-cancelled'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });
    await requests.cancel(me.id, request.id);
    await expect(requests.pay(ctx(a.id), request.id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });
});

describe('Reminders', () => {
  it('nudges only the people who have not paid', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const b = user(500_00n);

    const request = await requests.createSplit(me.id, key('remind'), {
      total: '20.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: a.handle }, { from: b.handle }],
    });
    await requests.pay(ctx(a.id), request.id);

    const result = await requests.remind(me.id, request.id);
    expect(result.reminded).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it('will not nudge the same person twice in a row', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const request = await requests.createRequest(me.id, key('cooldown'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    expect((await requests.remind(me.id, request.id)).reminded).toBe(1);
    // A reminder the recipient cannot turn off is indistinguishable from
    // harassment, and "remind" is a button an annoyed organiser will hold down.
    expect((await requests.remind(me.id, request.id)).reminded).toBe(0);
  });

  it('caps total reminders per participant', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const request = await requests.createRequest(me.id, key('cap'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    // Fast-forward past the cooldown by ageing the reminder, three times.
    for (let i = 0; i < 3; i++) {
      await requests.remind(me.id, request.id);
      await db.db
        .update(paymentRequestItems)
        .set({ remindedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
        .where(eq(paymentRequestItems.requestId, request.id));
    }
    expect((await requests.remind(me.id, request.id)).reminded).toBe(0);
  });

  it('lets only the requester remind', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const request = await requests.createRequest(me.id, key('remind-auth'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });
    await expect(requests.remind(a.id, request.id)).rejects.toThrow(/Only the requester/i);
  });
});

describe('Visibility', () => {
  it('shows a request to its requester and its participants only', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const stranger = user();

    const request = await requests.createRequest(me.id, key('visibility'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    await expect(requests.view(me.id, request.id)).resolves.toMatchObject({ id: request.id });
    await expect(requests.view(a.id, request.id)).resolves.toMatchObject({ id: request.id });
    // 404 rather than 403 — confirming an id exists is itself a leak.
    await expect(requests.view(stranger.id, request.id)).rejects.toThrow(/not found/i);
  });

  it('lists incoming and outgoing separately', async () => {
    const { requests } = services();
    const me = user();
    const a = user();

    const mine = await requests.createRequest(me.id, key('list-out'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    const outgoing = await requests.list(me.id, 'outgoing', 20);
    expect(outgoing.data.some((r) => r.id === mine.id)).toBe(true);

    const incoming = await requests.list(a.id, 'incoming', 20);
    expect(incoming.data.some((r) => r.id === mine.id)).toBe(true);

    // The requester is not asked to pay their own request.
    const myIncoming = await requests.list(me.id, 'incoming', 20);
    expect(myIncoming.data.some((r) => r.id === mine.id)).toBe(false);
  });

  it('pages properly instead of claiming there is nothing more', async () => {
    const { requests } = services();
    const me = user();
    const a = user();

    // Five requests, asked for two at a time.
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(
        await requests.createRequest(me.id, key(`page-${i}`), {
          from: [a.handle],
          asset: 'USD',
          amount: `${i + 1}.00`,
        }),
      );
    }

    const first = await requests.list(me.id, 'outgoing', 2);
    expect(first.data).toHaveLength(2);
    // The bug this replaces: `hasMore: false` regardless, so a client with more
    // rows than the page size was told in the envelope that it had them all.
    expect(first.meta.hasMore).toBe(true);
    expect(first.meta.nextCursor).toBeTruthy();

    const second = await requests.list(me.id, 'outgoing', 2, first.meta.nextCursor!);
    expect(second.data).toHaveLength(2);

    // No row appears on two pages, and none is skipped between them.
    const seen = [...first.data, ...second.data].map((r) => r.id);
    expect(new Set(seen).size).toBe(4);
    for (const id of seen) expect(created.some((c) => c.id === id)).toBe(true);
  });

  it('refuses a malformed cursor rather than silently restarting the list', async () => {
    const { requests } = services();
    const me = user();
    // Quietly resetting to page one would hide a client's paging bug while it
    // looped over the same rows forever.
    await expect(requests.list(me.id, 'outgoing', 20, 'not-a-real-cursor!!')).rejects.toMatchObject(
      { code: ErrorCode.VALIDATION_ERROR },
    );
  });

  it('orders incoming and outgoing the same way, so a request keeps its position', async () => {
    const { requests } = services();
    const me = user();
    const a = user();

    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(
        (
          await requests.createRequest(me.id, key(`order-${i}`), {
            from: [a.handle],
            asset: 'USD',
            amount: '1.00',
          })
        ).id,
      );
    }

    const outgoing = (await requests.list(me.id, 'outgoing', 20)).data
      .filter((r) => ids.includes(r.id))
      .map((r) => r.id);
    const incoming = (await requests.list(a.id, 'incoming', 20)).data
      .filter((r) => ids.includes(r.id))
      .map((r) => r.id);
    expect(incoming).toEqual(outgoing);
  });

  it('reports an expired request as expired without a sweeper having run', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const request = await requests.createRequest(me.id, key('expiry'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    await db.db
      .update(paymentRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(paymentRequests.id, request.id));

    // Derived on read, so a stale row can never be paid just because no
    // background job has visited it yet.
    expect((await requests.view(me.id, request.id)).status).toBe('expired');
    await expect(requests.pay(ctx(a.id), request.id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });

    // ...and the row now agrees with what the API said. Leaving it `pending`
    // would mean every reporting query disagrees with what users were told.
    const [row] = await db.db
      .select()
      .from(paymentRequests)
      .where(eq(paymentRequests.id, request.id));
    expect(row?.status).toBe('expired');
  });

  it('does not expire a request that was completed before its date', async () => {
    const { requests } = services();
    const me = user();
    const a = user(500_00n);
    const request = await requests.createRequest(me.id, key('done-then-expire'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });
    await requests.pay(ctx(a.id), request.id);

    await db.db
      .update(paymentRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(paymentRequests.id, request.id));

    // A terminal state is terminal — the clock cannot reopen it.
    expect((await requests.view(me.id, request.id)).status).toBe('completed');
  });
});

describe('Events', () => {
  it('emits a catalogued pay.request.created that satisfies the contract', async () => {
    const { requests } = services();
    const me = user();
    const [a, b] = [user(), user()];

    const request = await requests.createSplit(me.id, key('event'), {
      total: '30.00',
      asset: 'USD',
      method: 'even',
      participants: [{ from: a.handle }, { from: b.handle }],
    });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.requestCreated),
          sql`${outbox.payload}->>'aggregateId' = ${request.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === request.id,
    );
    expect(mine).toHaveLength(1);

    const envelope = eventEnvelopeSchema.parse(mine[0].payload);
    expect(envelope.actor).toBe(me.id);

    const check = validateEvent(Topics.pay.requestCreated, mine[0].payload);
    expect(check.ok, JSON.stringify(check)).toBe(true);

    const payload = envelope.payload as { toUserIds: string[]; amount: string; splitId?: string };
    expect(payload.toUserIds.sort()).toEqual([a.id, b.id].sort());
    expect(payload.amount).toBe('30.00');
    // A split has no separate identity in this product; the request is it.
    expect(payload.splitId).toBe(request.id);
  });

  it('omits splitId on a plain request', async () => {
    const { requests } = services();
    const me = user();
    const a = user();
    const request = await requests.createRequest(me.id, key('event-single'), {
      from: [a.handle],
      asset: 'USD',
      amount: '5.00',
    });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.requestCreated),
          sql`${outbox.payload}->>'aggregateId' = ${request.id}`,
        ),
      );
    const mine = rows.find(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === request.id,
    );
    const payload = (mine!.payload as { payload: { splitId?: string } }).payload;
    expect(payload.splitId).toBeUndefined();
  });
});
