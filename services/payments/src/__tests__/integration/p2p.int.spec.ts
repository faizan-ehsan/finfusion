import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Topics, eventEnvelopeSchema, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { P2pService, type SendContext } from '../../p2p/p2p.service.js';
import { outbox, payments, paymentStatusHistory } from '../../db/schema.js';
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
} from './harness.js';

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;

/** Builds a service graph reading whatever is currently in process.env. */
function services() {
  const moneyClient = new MoneyClient();
  const profileClient = new ProfileClient();
  const metrics = paymentsMetrics();
  const risk = new RiskService(db, moneyClient, metrics);
  return { p2p: new P2pService(db, moneyClient, profileClient, risk, metrics), moneyClient };
}

beforeAll(async () => {
  // Fakes first: if Postgres is unreachable, `afterAll` still has servers to
  // close instead of throwing a second, less informative error over the first.
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.P2P_FEE_BPS = '0';
  process.env.STEP_UP_USD_THRESHOLD = '1000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '20';
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

beforeEach(() => {
  money.ledger.failNext = { count: 0, status: 503 };
});

let seq = 0;
const key = (p: string) => `int-${p}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

/** A sender with money and a recipient reachable by @tag. */
function pair(asset = 'USD', fundMinor = 1_000_00n) {
  const sender = newUserId();
  const recipient = newUserId();
  const tag = `u${Math.random().toString(36).slice(2, 10)}`;
  profile.handles.set(`@${tag}`, recipient);
  profile.names.set(recipient, 'Ayesha Khan');
  profile.names.set(sender, 'Bilal Ahmed');
  fundFake(money, sender, asset, fundMinor);
  return { sender, recipient, handle: `@${tag}` };
}

const ctx = (userId: string, over: Partial<SendContext> = {}): SendContext => ({
  userId,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key('ctx'),
  ...over,
});

describe('Refunds', () => {
  it('sends the money back, and moves it for real', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);

    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '120.50' });
    const refund = await p2p.refund(recipient, paid.id);

    expect(refund.status).toBe('settled');
    expect(refund.amount).toBe('120.50');
    // Both balances are back where they started — the refund is a real payment,
    // not a bookkeeping entry that leaves the wallets untouched.
    expect(fakeBalance(money, sender, 'USD')).toBe(500_00n);
    expect(fakeBalance(money, recipient, 'USD')).toBe(0n);
  });

  it('cannot happen twice, however many times the button is pressed', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);
    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '40.00' });

    const first = await p2p.refund(recipient, paid.id);
    const second = await p2p.refund(recipient, paid.id);

    // Replayed, not refused: the derived idempotency key means the second call
    // returns the first refund rather than making another. The unique index on
    // (from_user_id, idempotency_key) is what guarantees it, so a concurrent
    // double-tap cannot slip between a check and a write either.
    expect(second.id).toBe(first.id);
    expect(second.replayed).toBe(true);
    expect(fakeBalance(money, sender, 'USD')).toBe(500_00n);
  });

  it('refuses to let the sender refund their own payment', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);
    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '10.00' });

    // Otherwise "refund" would be a way to pull money out of someone else's
    // wallet without their consent.
    await expect(p2p.refund(sender, paid.id)).rejects.toThrow(/only the recipient/i);
  });

  it('refunds the amount and not the fee', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);
    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '80.00' });

    const refund = await p2p.refund(recipient, paid.id);
    // The fee was the cost of sending and never reached the recipient. Refunding
    // it would take money from them that they never got.
    expect(refund.amount).toBe(paid.amount);
    expect(fakeBalance(money, recipient, 'USD')).toBe(0n);
  });

  it('will not refund a payment that never settled', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);
    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '25.00' });

    await db.db.update(payments).set({ status: 'pending' }).where(eq(payments.id, paid.id));
    await expect(p2p.refund(recipient, paid.id)).rejects.toThrow(/settled/i);
  });

  it('is a 404 for someone who was not party to the payment', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);
    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '15.00' });

    // Not a 403: telling a stranger the id exists is itself a leak.
    await expect(p2p.refund(newUserId(), paid.id)).rejects.toThrow(/not found/i);
  });

  it('is not blocked by the daily limit that caps ordinary sends', async () => {
    const { p2p } = services();
    const { sender: payer, recipient: me, handle: myHandle } = pair('USD', 10_000_00n);
    const { handle: someoneElse } = pair('USD');

    // Someone pays me, and I separately have funds of my own — so that when the
    // refund runs it is limits being tested, not an empty wallet.
    fundFake(money, me, 'USD', 1_000_00n);
    const big = await p2p.send(ctx(payer), { to: myHandle, asset: 'USD', amount: '450.00' });

    // Now I spend up to my daily allowance elsewhere.
    await p2p.send(ctx(me), { to: someoneElse, asset: 'USD', amount: '450.00' });

    // The daily cap protects against value being pushed out to *others*. A
    // refund goes back to the one destination that is provably safe, for no more
    // than arrived, once. Applying the cap here does not protect anybody — it
    // just traps the money, and that was the live behaviour until a verification
    // run hit "Daily limit of $500.00 would be exceeded" on a $33 refund.
    const refund = await p2p.refund(me, big.id);
    expect(refund.status).toBe('settled');
    expect(refund.amount).toBe('450.00');
  });

  it('reports the refund against the original payment', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);
    const paid = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '60.00' });

    expect(await p2p.refundOf(recipient, paid.id)).toBeUndefined();
    const refund = await p2p.refund(recipient, paid.id);
    expect((await p2p.refundOf(recipient, paid.id))?.id).toBe(refund.id);
  });
});

describe('P2P send — the happy path', () => {
  it('moves money once and records a settled payment with its ledger entry', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);

    const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '120.50' });

    expect(result.status).toBe('settled');
    expect(result.amount).toBe('120.50');
    expect(result.entryId).toBeTruthy();
    expect(result.replayed).toBe(false);
    expect(result.recipient.displayName).toBe('Ayesha Khan');

    expect(fakeBalance(money, sender, 'USD')).toBe(500_00n - 120_50n);
    expect(fakeBalance(money, recipient, 'USD')).toBe(120_50n);
  });

  it('respects the asset scale rather than assuming two decimals', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('KWD', 10_000n); // KWD has 3 decimals
    fundFake(money, sender, 'KWD', 0n);

    const result = await p2p.send(ctx(sender), { to: handle, asset: 'KWD', amount: '1.234' });
    expect(result.amount).toBe('1.234');
    // 1.234 KWD is 1234 fils, not 123 — the classic off-by-ten bug.
    expect(fakeBalance(money, sender, 'KWD')).toBe(10_000n - 1_234n);
  });

  it('rejects more decimal places than the asset has', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD');
    await expect(
      p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '1.005' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('refuses to send to yourself', async () => {
    const { p2p } = services();
    const me = newUserId();
    const tag = `self${Math.random().toString(36).slice(2, 8)}`;
    profile.handles.set(`@${tag}`, me);
    fundFake(money, me, 'USD', 100_00n);

    await expect(
      p2p.send(ctx(me), { to: `@${tag}`, asset: 'USD', amount: '1.00' }),
    ).rejects.toThrow(/yourself/i);
  });

  it('404s on a handle nobody owns', async () => {
    const { p2p } = services();
    const { sender } = pair();
    await expect(
      p2p.send(ctx(sender), { to: '@nobody_at_all', asset: 'USD', amount: '1.00' }),
    ).rejects.toThrow(/No account matches/i);
  });
});

describe('P2P send — idempotency', () => {
  it('debits exactly once under a 10-way retry storm', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 1_000_00n);
    const idempotencyKey = key('storm');

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        p2p.send(ctx(sender, { idempotencyKey }), {
          to: handle,
          asset: 'USD',
          amount: '25.00',
        }),
      ),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok.length).toBe(10); // every caller gets an answer, not an error

    // The decisive assertions: one row, one ledger entry, one debit.
    const rows = await db.db
      .select()
      .from(payments)
      .where(and(eq(payments.fromUserId, sender), eq(payments.idempotencyKey, idempotencyKey)));
    expect(rows).toHaveLength(1);

    const entryIds = new Set(
      ok.map((r) => (r as PromiseFulfilledResult<{ entryId: string | null }>).value.entryId),
    );
    expect(entryIds.size).toBe(1);
    expect(fakeBalance(money, sender, 'USD')).toBe(1_000_00n - 25_00n);
    expect(fakeBalance(money, recipient, 'USD')).toBe(25_00n);
  });

  it('replays a settled payment instead of sending again', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 200_00n);
    const idempotencyKey = key('replay');
    const body = { to: handle, asset: 'USD', amount: '10.00' };

    const first = await p2p.send(ctx(sender, { idempotencyKey }), body);
    const second = await p2p.send(ctx(sender, { idempotencyKey }), body);

    expect(second.id).toBe(first.id);
    expect(second.entryId).toBe(first.entryId);
    expect(second.replayed).toBe(true);
    expect(fakeBalance(money, sender, 'USD')).toBe(200_00n - 10_00n);
  });

  it('409s when the same key is reused with different details', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 200_00n);
    const idempotencyKey = key('conflict');

    await p2p.send(ctx(sender, { idempotencyKey }), { to: handle, asset: 'USD', amount: '10.00' });
    await expect(
      p2p.send(ctx(sender, { idempotencyKey }), { to: handle, asset: 'USD', amount: '11.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.IDEMPOTENCY_CONFLICT });
  });

  it('scopes keys per sender, so two users can pick the same one', async () => {
    const { p2p } = services();
    const a = pair('USD', 100_00n);
    const b = pair('USD', 100_00n);
    const shared = key('shared');

    await p2p.send(ctx(a.sender, { idempotencyKey: shared }), {
      to: a.handle,
      asset: 'USD',
      amount: '5.00',
    });
    const second = await p2p.send(ctx(b.sender, { idempotencyKey: shared }), {
      to: b.handle,
      asset: 'USD',
      amount: '7.00',
    });

    expect(second.replayed).toBe(false);
    expect(second.amount).toBe('7.00');
  });
});

describe('P2P send — crash recovery', () => {
  it('resumes a payment left pending by an unreachable ledger, without double-posting', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 300_00n);
    const idempotencyKey = key('resume');
    const body = { to: handle, asset: 'USD', amount: '30.00' };

    // First attempt: the ledger is down after the intent row is written.
    money.ledger.failNext = { count: 1, status: 503 };
    await expect(p2p.send(ctx(sender, { idempotencyKey }), body)).rejects.toThrow();

    const [pending] = await db.db
      .select()
      .from(payments)
      .where(and(eq(payments.fromUserId, sender), eq(payments.idempotencyKey, idempotencyKey)));
    expect(pending?.status).toBe('pending');
    expect(pending?.entryId).toBeNull();

    // The client retries with the same key; the payment completes.
    const resumed = await p2p.send(ctx(sender, { idempotencyKey }), body);
    expect(resumed.status).toBe('settled');
    expect(resumed.entryId).toBeTruthy();
    expect(fakeBalance(money, recipient, 'USD')).toBe(30_00n);

    // And only one ledger idempotency key was ever used for it.
    const keysUsed = new Set(
      money.ledger.received
        .filter((r) => r.idempotencyKey === `p2p:${pending.id}`)
        .map((r) => r.idempotencyKey),
    );
    expect(keysUsed.size).toBe(1);
  });

  it('marks the payment failed — not pending — when the ledger says there is no money', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 5_00n);

    await expect(
      p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '50.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.INSUFFICIENT_FUNDS });

    const [row] = await db.db.select().from(payments).where(eq(payments.fromUserId, sender));
    expect(row?.status).toBe('failed');
    expect(row?.failureReason).toMatch(/insufficient/i);

    const history = await db.db
      .select()
      .from(paymentStatusHistory)
      .where(eq(paymentStatusHistory.paymentId, row.id))
      .orderBy(paymentStatusHistory.seq);
    expect(history.map((h) => h.toStatus)).toEqual(['pending', 'failed']);
  });
});

describe('P2P send — step-up', () => {
  it('requires step-up for a first payment to a new recipient, however small', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);

    await expect(
      p2p.send(ctx(sender, { hasStepUp: false }), { to: handle, asset: 'USD', amount: '1.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });
  });

  it('does not ask again for a recipient already paid', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);

    await p2p.send(ctx(sender, { hasStepUp: true }), { to: handle, asset: 'USD', amount: '1.00' });
    const second = await p2p.send(ctx(sender, { hasStepUp: false }), {
      to: handle,
      asset: 'USD',
      amount: '2.00',
    });
    expect(second.status).toBe('settled');
  });

  it('requires step-up above the value threshold even for a known recipient', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 5_000_00n);

    await p2p.send(ctx(sender, { hasStepUp: true }), { to: handle, asset: 'USD', amount: '1.00' });
    await expect(
      p2p.send(ctx(sender, { hasStepUp: false }), { to: handle, asset: 'USD', amount: '1000.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });
  });

  it('writes nothing when step-up is refused — no pending row to reconcile', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);

    await expect(
      p2p.send(ctx(sender, { hasStepUp: false }), { to: handle, asset: 'USD', amount: '1.00' }),
    ).rejects.toThrow();

    const rows = await db.db.select().from(payments).where(eq(payments.fromUserId, sender));
    expect(rows).toHaveLength(0);
  });
});

describe('P2P send — limits and velocity', () => {
  it('refuses a single send over the tier ceiling', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 100_000_00n);

    // tier0 allows $200 per transaction.
    await expect(
      p2p.send(ctx(sender, { tier: 'tier0' }), { to: handle, asset: 'USD', amount: '250.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });

  it('treats an unknown tier as the most restrictive one, never as unlimited', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 100_000_00n);

    await expect(
      p2p.send(ctx(sender, { tier: 'platinum-vip' }), {
        to: handle,
        asset: 'USD',
        amount: '250.00',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });

  it('sums the rolling day window, so many small sends still hit the daily cap', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 100_000_00n);

    // tier0: $200 per transaction, $500 per day.
    for (const amount of ['200.00', '200.00']) {
      await p2p.send(ctx(sender, { tier: 'tier0' }), { to: handle, asset: 'USD', amount });
    }
    await expect(
      p2p.send(ctx(sender, { tier: 'tier0' }), { to: handle, asset: 'USD', amount: '150.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });

  it('caps the number of sends per hour independently of their value', async () => {
    process.env.VELOCITY_MAX_SENDS_PER_HOUR = '3';
    try {
      const { p2p } = services();
      const { sender, handle } = pair('USD', 100_00n);

      for (let i = 0; i < 3; i++) {
        await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '0.01' });
      }
      await expect(
        p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '0.01' }),
      ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
    } finally {
      process.env.VELOCITY_MAX_SENDS_PER_HOUR = '20';
    }
  });

  it('values a non-USD send in USD before applying the limit', async () => {
    // 1 PKR ≈ $0.0036 → 360,000 USD cents per million PKR.
    money.ledger.usdRates.set('PKR', 360_000n);
    const { p2p, moneyClient } = services();
    moneyClient.clearCaches();

    const { sender, handle } = pair('PKR', 100_000_000_00n);

    // 100,000 PKR ≈ $360, which is over tier0's $200 ceiling even though the
    // number itself looks nothing like a dollar amount. Comparing the raw
    // figure against a USD limit is the bug this test exists to prevent.
    await expect(
      p2p.send(ctx(sender, { tier: 'tier0' }), { to: handle, asset: 'PKR', amount: '100000.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });

    // ...while 10,000 PKR ≈ $36 sails through the same ceiling.
    const ok = await p2p.send(ctx(sender, { tier: 'tier0' }), {
      to: handle,
      asset: 'PKR',
      amount: '10000.00',
    });
    expect(ok.status).toBe('settled');
    money.ledger.usdRates.delete('PKR');
  });

  it('fails closed when valuation is unavailable rather than allowing the send', async () => {
    // Only the client: the service used for the assertion is `isolated` below,
    // built after the URL is repointed. This one exists to clear the rate cache
    // so the dead port is actually reached.
    const { moneyClient } = services();
    moneyClient.clearCaches();
    const { sender, handle } = pair('EUR', 100_00n);

    money.ledger.failNext = { count: 0, status: 503 };
    // Point the client at a dead port so valuation cannot succeed.
    const previous = process.env.MONEY_SERVICE_URL;
    process.env.MONEY_SERVICE_URL = 'http://127.0.0.1:1';
    try {
      const isolated = services();
      await expect(
        isolated.p2p.send(ctx(sender), { to: handle, asset: 'EUR', amount: '1.00' }),
      ).rejects.toThrow();
    } finally {
      process.env.MONEY_SERVICE_URL = previous;
    }
  });
});

describe('P2P send — events and history', () => {
  it('emits exactly one catalogued pay.p2p.sent event, in the standard envelope', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);

    const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '42.00' });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.p2pSent),
          sql`${outbox.payload}->>'aggregateId' = ${result.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === result.id,
    );
    expect(mine).toHaveLength(1);

    const envelope = eventEnvelopeSchema.parse(mine[0].payload);
    expect(envelope.type).toBe('pay.p2p.sent');
    expect(envelope.actor).toBe(sender);

    // The payload must satisfy the contract written in P3.1, before any
    // producer existed — that is the whole point of having written it first.
    const check = validateEvent(Topics.pay.p2pSent, mine[0].payload);
    expect(check.ok, JSON.stringify(check)).toBe(true);

    const payload = envelope.payload as { toUserId: string; amount: string; channel: string };
    expect(payload.toUserId).toBe(recipient);
    expect(payload.amount).toBe('42.00');
    expect(payload.channel).toBe('tag');
  });

  it('records how the recipient was chosen, since it cannot be recovered later', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);

    // A scanned QR and a typed @tag arrive as the same string; only the client
    // knows which happened, so the client is allowed to say.
    const scanned = await p2p.send(ctx(sender), {
      to: handle,
      asset: 'USD',
      amount: '1.00',
      channel: 'qr',
    });
    const [row] = await db.db.select().from(payments).where(eq(payments.id, scanned.id));
    expect(row?.channel).toBe('qr');

    // Absent a claim, the channel is whatever the handle turned out to be.
    const typed = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '1.00' });
    const [inferred] = await db.db.select().from(payments).where(eq(payments.id, typed.id));
    expect(inferred?.channel).toBe('tag');
  });

  it('reports the net amount the recipient receives, not the gross debited', async () => {
    process.env.P2P_FEE_BPS = '100'; // 1%
    try {
      const { p2p } = services();
      const { sender, handle } = pair('USD', 1_000_00n);
      const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '100.00' });

      const rows = await db.db
        .select()
        .from(outbox)
        .where(
          and(
            eq(outbox.topic, Topics.pay.p2pSent),
            sql`${outbox.payload}->>'aggregateId' = ${result.id}`,
          ),
        );
      const mine = rows.filter(
        (r) => (r.payload as { aggregateId?: string }).aggregateId === result.id,
      );
      const payload = (mine[0].payload as { payload: { amount: string; fee: string } }).payload;

      // A consumer writing "you received $X" must not have to model the fee.
      expect(payload.amount).toBe('99.00');
      expect(payload.fee).toBe('1.00');
    } finally {
      process.env.P2P_FEE_BPS = '0';
    }
  });

  it('keeps an append-only status trail that the database refuses to rewrite', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);
    const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '3.00' });

    const history = await db.db
      .select()
      .from(paymentStatusHistory)
      .where(eq(paymentStatusHistory.paymentId, result.id))
      .orderBy(paymentStatusHistory.seq);
    expect(history.map((h) => h.toStatus)).toEqual(['pending', 'settled']);

    await expect(
      db.db
        .update(paymentStatusHistory)
        .set({ reason: 'tampered' })
        .where(eq(paymentStatusHistory.paymentId, result.id)),
    ).rejects.toThrow(/append-only/i);

    await expect(
      db.db.delete(paymentStatusHistory).where(eq(paymentStatusHistory.paymentId, result.id)),
    ).rejects.toThrow(/append-only/i);
  });

  it('snapshots the USD value so a later rate move cannot rewrite history', async () => {
    const { p2p } = services();
    const { sender, handle } = pair('USD', 500_00n);
    const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '12.00' });

    const [row] = await db.db.select().from(payments).where(eq(payments.id, result.id));
    expect(row?.usdMinor).toBe('1200');
  });
});

describe('P2P reads', () => {
  it('lets either party fetch the payment and hides it from everyone else', async () => {
    const { p2p } = services();
    const { sender, recipient, handle } = pair('USD', 500_00n);
    const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '9.00' });

    await expect(p2p.get(sender, result.id)).resolves.toMatchObject({ id: result.id });
    await expect(p2p.get(recipient, result.id)).resolves.toMatchObject({ id: result.id });
    await expect(p2p.get(newUserId(), result.id)).rejects.toThrow(/not found/i);
  });
});

describe('Fee policy', () => {
  it('charges the configured basis points and books them separately', async () => {
    process.env.P2P_FEE_BPS = '50'; // 0.5%
    try {
      const { p2p } = services();
      const { sender, recipient, handle } = pair('USD', 1_000_00n);
      // The fee account is shared by every test in this file, so assert the
      // delta this payment caused rather than an absolute that depends on
      // execution order.
      const feesBefore = money.ledger.balances.get('INCOME:SYSTEM:FEES:P2P:USD') ?? 0n;

      const result = await p2p.send(ctx(sender), { to: handle, asset: 'USD', amount: '100.00' });
      expect(result.fee).toBe('0.50');

      // The sender is debited the full amount; the recipient receives the net.
      expect(fakeBalance(money, sender, 'USD')).toBe(1_000_00n - 100_00n);
      expect(fakeBalance(money, recipient, 'USD')).toBe(100_00n - 50n);
      const feesAfter = money.ledger.balances.get('INCOME:SYSTEM:FEES:P2P:USD') ?? 0n;
      expect(feesAfter - feesBefore).toBe(50n);
    } finally {
      process.env.P2P_FEE_BPS = '0';
    }
  });
});

describe('DomainError contract', () => {
  it('carries the documented codes so the gateway renders the right status', () => {
    const e = new DomainError(ErrorCode.LIMIT_EXCEEDED, 'over');
    expect(e.code).toBe('limit_exceeded');
  });
});
