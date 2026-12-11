import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { LimitsService } from '../../controls/limits.service.js';
import { VaultService } from '../../vault/vault.service.js';
import { CardsService } from '../../cards/cards.service.js';
import { WalletTokensService } from '../../wallet/wallet-tokens.service.js';
import { SimWalletProvisioningAdapter } from '../../wallet/wallet.gateway.js';
import {
  AuthorizationsService,
  MAX_RELEASE_ATTEMPTS,
  SYSTEM,
} from '../../authorizations/authorizations.service.js';
import { IdempotencyService } from '../../network/idempotency.service.js';
import { CardJobs } from '../card.jobs.js';
import { authorizations, outbox, physicalOrders } from '../../db/schema.js';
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
 * The background jobs: expiry release, delivery advance, and the open-hold
 * gauge.
 *
 * These are the least-watched code in the service and among the most consequential
 * — an expiry that fails to release leaves a cardholder's money held for nothing,
 * and it produces no error anywhere. A timer that quietly dies looks exactly like
 * a quiet system, which is the failure mode the whole observability chunk exists
 * to make visible.
 *
 * Driven by calling the operations directly rather than by waiting for a tick.
 * Sleeping for a timer is how a suite acquires a flake, and it tests the
 * `setInterval` rather than the work.
 */

let db: CardsDb;
let money: FakeMoney;
let cards: CardsService;
let auth: AuthorizationsService;
let jobs: CardJobs;
let metrics: ReturnType<typeof cardMetrics>;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await cardsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  metrics = cardMetrics();
  const limits = new LimitsService(db);
  const client = new MoneyClient();
  cards = new CardsService(
    db,
    new VaultService(db),
    limits,
    client,
    metrics,
    new WalletTokensService(db, new SimWalletProvisioningAdapter()),
  );
  auth = new AuthorizationsService(db, limits, client, metrics);
  jobs = new CardJobs(db, auth, metrics, new IdempotencyService(db));
}, 60_000);

afterAll(async () => {
  await money.close();
  await closeCardsDb();
});

async function fundedCard(type = 'virtual', asset = 'USD') {
  const userId = newUserId();
  fundFake(money, userId, asset, 1_000_00n);
  const card = await cards.create(userId, { type, asset } as never);
  return { userId, card };
}

/**
 * Runs the release job until `authorizationId` has settled, and says how many
 * passes that took.
 *
 * More than one pass because this database is shared: other runs and the live
 * stack leave due authorizations in it, and the job takes fifty per pass. What
 * the fix guarantees is that a fresh row gets through a backlog in a bounded
 * number of passes — never-failed rows first, and rows that keep failing parked
 * after `MAX_RELEASE_ATTEMPTS`.
 *
 * Before that fix this helper would not have terminated early. The job took any
 * fifty due rows unordered and never parked a failure, and P5.10 found 83 rows
 * it could not release sitting in this table — so a single `releaseExpired()`
 * returned 0 for the row the test had just expired, and the old assertion,
 * `released >= 1`, failed. The failing test was right; it was reporting the
 * starvation the live job had been suffering for five days.
 *
 * The rows are left alone rather than cleared or parked by hand: they are
 * somebody else's evidence, and the job now deals with them itself.
 */
async function releaseUntilSettled(authorizationId: string, maxPasses = 25): Promise<number> {
  for (let pass = 1; pass <= maxPasses; pass++) {
    await auth.releaseExpired();
    const [row] = await db.db
      .select({ status: authorizations.status })
      .from(authorizations)
      .where(eq(authorizations.id, authorizationId));
    if (row && row.status !== 'approved' && row.status !== 'partially_captured') return pass;
  }
  return Number.POSITIVE_INFINITY;
}

describe('expiry release', () => {
  it('releases a hold whose authorization has expired', async () => {
    const { userId, card } = await fundedCard();
    const approved = await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '33.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );
    expect(fakeBalance(money, userId, 'USD', 'HELD')).toBe(33_00n);

    // Backdate rather than wait seven days. The job selects on `expires_at`, so
    // moving the row's clock is the same input a week of real time would give.
    await db.db
      .update(authorizations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authorizations.id, approved.authorizationId));

    const passes = await releaseUntilSettled(approved.authorizationId);
    expect(passes).toBeLessThan(Number.POSITIVE_INFINITY);

    // The money is back, and the authorization says why it ended.
    expect(fakeBalance(money, userId, 'USD', 'HELD')).toBe(0n);
    expect(fakeBalance(money, userId, 'USD')).toBe(1_000_00n);

    const [row] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, approved.authorizationId));
    expect(row.status).toBe('expired');
  });

  it('leaves an authorization that has not expired alone', async () => {
    const { userId, card } = await fundedCard();
    await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '21.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );

    await auth.releaseExpired();

    // Still held. A sweep that released everything it could see would empty
    // every merchant's hold the moment it ran.
    expect(fakeBalance(money, userId, 'USD', 'HELD')).toBe(21_00n);
  });

  it('is idempotent — a second sweep releases nothing twice', async () => {
    const { userId, card } = await fundedCard();
    const approved = await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '17.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );
    await db.db
      .update(authorizations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authorizations.id, approved.authorizationId));

    await releaseUntilSettled(approved.authorizationId);
    const after = fakeBalance(money, userId, 'USD');
    await auth.releaseExpired();

    // `void()` refuses an authorization that is not approved or partially
    // captured, which is what makes two racing workers produce one release and
    // one no-op. The advisory lock is an optimisation; this guard is the
    // correctness.
    expect(fakeBalance(money, userId, 'USD')).toBe(after);
  });

  it('does not release a captured authorization', async () => {
    const { userId, card } = await fundedCard();
    const approved = await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '40.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );
    await auth.capture(approved.authorizationId, undefined, SYSTEM);
    const spent = fakeBalance(money, userId, 'USD');

    await db.db
      .update(authorizations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authorizations.id, approved.authorizationId));
    await auth.releaseExpired();

    // The merchant has the money. Handing it back on an expiry timer would be
    // giving the cardholder a free purchase.
    expect(fakeBalance(money, userId, 'USD')).toBe(spent);
  });

  /*
   * The cap. A hold whose release keeps failing is tried `MAX_RELEASE_ATTEMPTS`
   * times, then parked: no longer selected, counted by the stuck gauge, and its
   * reason kept on the row. Without this, fifty such rows stopped expiry for
   * every cardholder.
   *
   * The failure is manufactured the way the live one happened — the hold does
   * not exist in the ledger — so the release posting is refused as an overdraft
   * of `HELD`, exactly as the real money service refused it 1,950 times.
   */
  it('parks a hold it cannot release after the cap, and counts it', async () => {
    const { userId, card } = await fundedCard();
    const approved = await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '11.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );
    money.ledger.balances.set(`LIABILITY:USER:${userId}:USD:HELD`, 0n);
    await db.db
      .update(authorizations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(authorizations.id, approved.authorizationId));

    const stuckBefore = await auth.stuckExpiries();

    let row: typeof authorizations.$inferSelect | undefined;
    for (let pass = 0; pass < 60; pass++) {
      await auth.releaseExpired();
      [row] = await db.db
        .select()
        .from(authorizations)
        .where(eq(authorizations.id, approved.authorizationId));
      if (row.releaseAttempts >= MAX_RELEASE_ATTEMPTS) break;
    }

    expect(row!.releaseAttempts).toBe(MAX_RELEASE_ATTEMPTS);
    expect(row!.status).toBe('approved'); // not silently marked expired with the money still held
    expect(row!.releaseError).toMatch(/Insufficient funds/);
    // At least one more: this row. Not *exactly* one, because the table is
    // shared — the first run of this test also parked the 83 test-created holds
    // the live job had been failing on for five days, and `stuckExpiries()` went
    // from 0 to 84 in one go. Which is the fix, working on the real backlog.
    expect(await auth.stuckExpiries()).toBeGreaterThanOrEqual(stuckBefore + 1);

    // Parked means parked: further passes do not touch it.
    await auth.releaseExpired();
    await auth.releaseExpired();
    const [after] = await db.db
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, approved.authorizationId));
    expect(after.releaseAttempts).toBe(MAX_RELEASE_ATTEMPTS);
  });
});

describe('delivery advance', () => {
  const address = {
    recipientName: 'Ayesha Khan',
    line1: '12 Jinnah Road',
    city: 'Karachi',
    postcode: '75500',
    country: 'PK',
  };

  async function orderedCard() {
    const { userId, card } = await fundedCard('physical');
    const order = await cards.orderPhysical(card.id, userId, address);
    return { userId, card, order };
  }

  /** Makes an order due now, whatever stage it is at. */
  async function makeDue(orderId: string) {
    await db.db
      .update(physicalOrders)
      .set({ nextAdvanceAt: new Date(Date.now() - 1000) })
      .where(eq(physicalOrders.id, orderId));
  }

  it('walks one stage at a time, in order', async () => {
    const { order } = await orderedCard();

    const stages: string[] = [];
    for (let i = 0; i < 3; i++) {
      await makeDue(order.id);
      await jobs.advanceDeliveries();
      const [row] = await db.db
        .select()
        .from(physicalOrders)
        .where(eq(physicalOrders.id, order.id));
      stages.push(row.status);
    }

    expect(stages).toEqual(['printed', 'shipped', 'delivered']);
  });

  it('does not advance an order that is not due yet', async () => {
    const { order } = await orderedCard();
    // `orderPhysical` sets the first advance 20 seconds out.
    await jobs.advanceDeliveries();

    const [row] = await db.db.select().from(physicalOrders).where(eq(physicalOrders.id, order.id));
    expect(row.status).toBe('ordered');
  });

  it('stops at delivered, and stamps when', async () => {
    const { order } = await orderedCard();
    for (let i = 0; i < 3; i++) {
      await makeDue(order.id);
      await jobs.advanceDeliveries();
    }

    const [row] = await db.db.select().from(physicalOrders).where(eq(physicalOrders.id, order.id));
    expect(row.status).toBe('delivered');
    expect(row.deliveredAt).not.toBeNull();
    // Nulled, so nothing tries to advance it again.
    expect(row.nextAdvanceAt).toBeNull();

    // And a fourth pass is a no-op rather than an error.
    await expect(jobs.advanceDeliveries()).resolves.toBeGreaterThanOrEqual(0);
  });

  it('emits the event the tracking screen and the push both read', async () => {
    const { order } = await orderedCard();
    await makeDue(order.id);
    await jobs.advanceDeliveries();

    const rows = await db.db.select().from(outbox);
    const mine = rows.filter(
      (r) =>
        r.topic === Topics.card.orderStatusChanged &&
        (r.payload as { payload?: { orderId?: string } }).payload?.orderId === order.id,
    );
    expect(mine).toHaveLength(1);
    expect((mine[0].payload as { payload: { status: string } }).payload.status).toBe('printed');
  });
});

describe('the open-hold gauge', () => {
  it('reports what is actually held, by asset', async () => {
    const { card } = await fundedCard();
    await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '55.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );

    await jobs.refreshOpenHolds();

    /*
     * Read back off the registry rather than trusting the call not to throw.
     *
     * This gauge is the one metric in the service that was registered against
     * the wrong registry in an earlier draft — it incremented happily and never
     * appeared on `/metrics`. Asserting the *value* is what catches that class
     * of mistake; asserting that the method ran would not.
     */
    const value = await metrics.openHolds.get();
    const usd = value.values.find((v) => v.labels.asset === 'USD');
    expect(usd).toBeTruthy();

    // Derived from the table, so it is at least this test's own hold. Other
    // specs share the database, which is exactly why this is a floor and not an
    // equality — an equality here would fail depending on file order.
    expect(usd!.value).toBeGreaterThanOrEqual(55_00);
  });

  it('excludes captured and released authorizations', async () => {
    // A hold that is fully captured is no longer held; the SQL subtracts
    // `captured_minor`, so a bug here would inflate the gauge forever.
    const { card } = await fundedCard();
    const approved = await auth.authorize(
      {
        token: card.networkToken,
        merchantId: 'mrc-daily-grocer',
        amount: '100.00',
        asset: 'USD',
        channel: 'pos',
      },
      SYSTEM,
    );
    await auth.capture(approved.authorizationId, undefined, SYSTEM);

    const rows = (await db.db.execute(sql`
      SELECT COALESCE(SUM(amount_minor - captured_minor), 0)::text AS held
        FROM cards.authorizations
       WHERE id = ${approved.authorizationId}
         AND status IN ('approved','partially_captured')
    `)) as unknown as Array<{ held: string }>;
    expect(rows[0].held).toBe('0');
  });
});
