import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Topics, buildEvent } from '@finfusion/events';
import { CardOutboxRelay } from '../outbox.relay.js';
import { outbox } from '../../db/schema.js';
import {
  cardsDb,
  closeCardsDb,
  newUserId,
  type CardsDb,
} from '../../__tests__/integration/harness.js';

/**
 * The outbox relay, against real Postgres and a real HTTP notification sink.
 *
 * This is the seam every card event in the system passes through, and it had no
 * test at all — which is how its four counters ended up charted nowhere until
 * `verify-observability.mjs` went looking. The properties that matter here are
 * the ones a retry loop gets wrong quietly:
 *
 * - a delivered event is marked published and **never sent twice**
 * - a failure is retried with its error recorded, not lost
 * - a permanently-failing row is parked rather than starving the queue behind it
 * - a topic nobody needs to hear about is a *success*, not a delivery failure
 *
 * The sink is a real HTTP server rather than a stubbed `fetch`, for the reason
 * the harness sets out: the wiring — the URL, the headers, the JSON shape — is
 * the part most likely to be wrong in production, and a stub skips exactly that.
 *
 * ## The sink used to answer 202 to anything, and that cost the whole feature
 *
 * The paragraph above was written before this file could act on it. The sink
 * recorded the request *body* and nothing else, and answered 202 whatever the
 * path — so every assertion here passed while the relay posted to
 * `/api/v1/internal/notifications`, a route the notification service does not
 * have, with no `x-internal-key`, and a `data` field where the DTO reads `vars`.
 * Three faults, a 404 each time, and not one card notification ever delivered.
 *
 * It was found from the other end: `verify-cards.mjs` grew a section asserting
 * the last clause of P05's acceptance criterion — *"push fires on each event"* —
 * and nothing arrived.
 *
 * A gate that passes by not looking is worse than no gate, because it is also
 * an argument against looking. So the sink now records the URL and headers, and
 * the first test below asserts all three.
 */

let db: CardsDb;
let relay: CardOutboxRelay;

/** Every notification the relay actually sent, with how it was sent. */
interface Received {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

interface Sink {
  server: Server;
  url: string;
  received: Received[];
  /**
   * Answer the next N requests with this status instead of 202.
   *
   * **Mutate it, never reassign it.** `startSink` spreads its state into the
   * returned object, so `sink.failNext` and the object the HTTP handler closes
   * over are the same reference — `sink.failNext.count = 1` reaches the server
   * and `sink.failNext = { count: 1, ... }` does not. The first draft of this
   * file assigned, and both failure tests reported `expected +0 to be 1`
   * against a sink that had cheerfully returned 202 to everything. `fail()`
   * below exists so no test has to remember which of those it is.
   */
  failNext: { count: number; status: number };
}

let sink: Sink;
/** payments' activity sink (M06) — separate, so the notification counts below stay about notifications. */
let activity: Sink;
/** The merchant service's chargeback intake (P6.8). */
let merchant: Sink;

async function startSink(): Promise<Sink> {
  const state: Omit<Sink, 'server' | 'url'> = {
    received: [],
    failNext: { count: 0, status: 503 },
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (state.failNext.count > 0) {
        state.failNext.count -= 1;
        res.writeHead(state.failNext.status).end('{}');
        return;
      }
      state.received.push({
        url: req.url ?? '',
        headers: req.headers,
        body: JSON.parse(raw || '{}') as Record<string, unknown>,
      });
      res.writeHead(202, { 'content-type': 'application/json' }).end('{}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}`, ...state };
}

beforeAll(async () => {
  sink = await startSink();
  activity = await startSink();
  merchant = await startSink();
  process.env.NOTIFICATION_SERVICE_URL = sink.url;
  process.env.PAYMENTS_SERVICE_URL = activity.url;
  process.env.MERCHANT_SERVICE_URL = merchant.url;
  db = await cardsDb();
  relay = new CardOutboxRelay(db);
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => sink.server.close(() => resolve()));
  await new Promise<void>((resolve) => activity.server.close(() => resolve()));
  await new Promise<void>((resolve) => merchant.server.close(() => resolve()));
  await closeCardsDb();
});

/*
 * A clean queue per test.
 *
 * `drain()` takes the oldest fifty *unpublished* rows, and every other spec in
 * this service writes to the same table. Without this, a test asserting "one
 * notification was sent" would be counting the residue of whatever ran before
 * it — and would pass or fail depending on file order, which is the worst kind
 * of test.
 *
 * Marked published rather than deleted: the rows are somebody else's evidence.
 */
beforeEach(async () => {
  await db.db.execute(
    sql`UPDATE cards.outbox SET published_at = now() WHERE published_at IS NULL`,
  );
  sink.received.length = 0;
  sink.failNext.count = 0;
  activity.received.length = 0;
  activity.failNext.count = 0;
  merchant.received.length = 0;
  merchant.failNext.count = 0;
});

/** Makes the sink refuse the next `count` requests. Mutates; see `Sink`. */
function fail(count: number, status = 503): void {
  sink.failNext.count = count;
  sink.failNext.status = status;
}

/**
 * Puts a row on the queue.
 *
 * The payloads here are **deliberately minimal** — this file is about the
 * relay's delivery behaviour, and the relay does not validate payloads. It reads
 * `payload.userId`, picks a template by topic, and posts. So a payload with two
 * fields is the right fixture for testing that.
 *
 * It is not a valid catalogue event, and that is worth knowing because these
 * rows persist in a shared table: `authorizations.int.spec.ts` validates its
 * events against the registry, and its first draft took the newest row of a
 * given topic — which was one of these, and failed. That spec now filters by the
 * authorization it created, which is the correct fix on both sides.
 */
async function enqueue(topic: string, payload: Record<string, unknown>) {
  const [row] = await db.db
    .insert(outbox)
    .values({
      topic,
      payload: buildEvent({
        type: topic,
        aggregateId: (payload.cardId as string) ?? newUserId(),
        traceId: newUserId(),
        actor: (payload.userId as string) ?? 'test',
        payload,
      }),
    })
    .returning();
  return row;
}

describe('the activity feed sink (M06)', () => {
  it('sends captures, refunds and chargebacks to payments, whole envelope and internal key', async () => {
    const userId = newUserId();
    for (const topic of [Topics.card.captured, Topics.card.refunded, Topics.card.chargebackOpened]) {
      await enqueue(topic, { userId, cardId: newUserId(), amount: '12.00', asset: 'USD' });
    }
    await relay.drain();
    expect(activity.received).toHaveLength(3);
    for (const r of activity.received) {
      expect(r.url).toBe('/api/v1/internal/activity/card-events');
      expect(r.headers['x-internal-key']).toBe(process.env.INTERNAL_API_KEY ?? 'dev-internal-key');
      expect(r.body).toHaveProperty('id');
      expect(r.body).toHaveProperty('payload');
    }
  });

  it('does not send an authorization — a hold is not yet a movement', async () => {
    await enqueue(Topics.card.authApproved, { userId: newUserId(), cardId: newUserId(), amount: '1.00', asset: 'USD', merchantName: 'X' });
    await relay.drain();
    expect(activity.received).toHaveLength(0);
    expect(sink.received).toHaveLength(1);
  });

  it('holds the notification back when the feed cannot take the event, and delivers both on retry', async () => {
    activity.failNext.count = 1;
    activity.failNext.status = 503;
    const row = await enqueue(Topics.card.captured, { userId: newUserId(), cardId: newUserId(), amount: '3.00', asset: 'USD' });
    await relay.drain();
    const [after] = await db.db.select().from(outbox).where(sql`${outbox.id} = ${row.id}`);
    expect(after?.publishedAt).toBeNull();
    expect(sink.received).toHaveLength(0);
    await relay.drain();
    expect(activity.received).toHaveLength(1);
    expect(sink.received).toHaveLength(1);
  });
});

describe('chargebacks at FinFusion merchants (P6.8)', () => {
  const chargeback = (initiatedBy: 'cardholder' | 'acquirer', networkMerchantId = 'ffm-6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d') => ({
    userId: newUserId(),
    cardId: newUserId(),
    chargebackId: newUserId(),
    amount: '20.00',
    asset: 'USD',
    merchantName: 'Lamp Shop',
    cardLast4: '4242',
    reason: 'Not received',
    networkMerchantId,
    initiatedBy,
  });

  it('delivers a cardholder’s chargeback to the merchant service — whole envelope, internal key — and tells the cardholder a dispute opened', async () => {
    const p = chargeback('cardholder');
    await enqueue(Topics.card.chargebackOpened, p);
    await relay.drain();
    expect(merchant.received).toHaveLength(1);
    expect(merchant.received[0].url).toBe('/api/v1/internal/disputes/card-chargebacks');
    expect(merchant.received[0].headers['x-internal-key']).toBe(process.env.INTERNAL_API_KEY ?? 'dev-internal-key');
    expect(merchant.received[0].body).toMatchObject({ type: Topics.card.chargebackOpened, payload: { chargebackId: p.chargebackId } });
    expect(sink.received.map((r) => r.body.templateKey)).toEqual(['card.chargeback']);
  });

  it('keeps an acquirer’s chargeback — a dispute the merchant lost — from the merchant, and tells the cardholder it was decided for them', async () => {
    await enqueue(Topics.card.chargebackOpened, chargeback('acquirer'));
    await relay.drain();
    expect(merchant.received).toHaveLength(0);
    expect(sink.received.map((r) => r.body.templateKey)).toEqual(['card.dispute_refunded']);
  });

  it('sends nothing to the merchant service for a purchase at a simulated merchant', async () => {
    await enqueue(Topics.card.chargebackOpened, chargeback('cardholder', 'mrc-daily-grocer'));
    await relay.drain();
    expect(merchant.received).toHaveLength(0);
    expect(sink.received).toHaveLength(1);
  });

  it('holds the row — and the notification — until the merchant service has taken it', async () => {
    merchant.failNext.count = 1;
    merchant.failNext.status = 503;
    const row = await enqueue(Topics.card.chargebackOpened, chargeback('cardholder'));
    await relay.drain();
    const [after] = await db.db.select().from(outbox).where(sql`${outbox.id} = ${row.id}`);
    expect(after?.publishedAt).toBeNull();
    expect(after?.lastError).toMatch(/merchant dispute sink responded 503/);
    expect(sink.received).toHaveLength(0);
    await relay.drain();
    expect(merchant.received).toHaveLength(1);
    expect(sink.received).toHaveLength(1);
  });

  it('puts a reversal in the feed and tells the cardholder why the money left', async () => {
    await enqueue(Topics.card.chargebackReversed, { ...chargeback('cardholder'), collected: '20.00', uncollected: '0.00' });
    await relay.drain();
    expect(activity.received).toHaveLength(1);
    expect(merchant.received).toHaveLength(0);
    expect(sink.received.map((r) => r.body.templateKey)).toEqual(['card.chargeback_reversed']);
  });
});

describe('delivery', () => {
  it('sends a notification and marks the row published', async () => {
    const userId = newUserId();
    const row = await enqueue(Topics.card.authApproved, {
      userId,
      cardId: newUserId(),
      amount: '42.50',
      asset: 'USD',
      merchantName: 'Daily Grocer',
    });

    const result = await relay.drain();
    expect(result.published).toBe(1);
    expect(result.failed).toBe(0);

    expect(sink.received).toHaveLength(1);
    const sent = sink.received[0];

    // --- The wiring, which is what was wrong -------------------------------
    //
    // The notification service has exactly one send route. Asserting the path
    // is what the previous version of this file skipped, and skipping it is
    // what let a 404-per-event ship.
    expect(sent.url).toBe('/api/v1/notifications/send');
    // A relay must authenticate as a service, never as a user. Same assertion
    // the money relay's spec has made since M02.
    expect(sent.headers['x-internal-key']).toBeTruthy();

    // --- The body, in the shape SendNotificationDto declares ----------------
    expect(sent.body.userId).toBe(userId);
    expect(sent.body.templateKey).toBe('card.authorized');
    // `vars`, not `data`. The DTO reads `vars`, and a template rendered with an
    // empty variable bag is the blank-notification failure in its second form.
    const vars = sent.body.vars as Record<string, unknown> | undefined;
    expect(vars, 'the payload must arrive as `vars`').toBeTruthy();
    expect(vars!.merchantName).toBe('Daily Grocer');
    expect(vars!.amount).toBe('42.50');

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
    expect(after.lastError).toBeNull();
  });

  it('does not send the same event twice', async () => {
    await enqueue(Topics.card.captured, { userId: newUserId(), cardId: newUserId() });

    await relay.drain();
    await relay.drain();

    // The second drain finds nothing due, because the first marked it
    // published. At-least-once delivery with no *deliberate* duplicates.
    expect(sink.received).toHaveLength(1);
  });

  /**
   * Two events about one card are two notifications.
   *
   * Worth its own test because every event about a card shares an
   * `aggregateId`, and any de-duplication that reached for the obvious key
   * would silently treat a capture as a replay of the authorization and drop
   * it — leaving a cardholder told their card was charged and never told the
   * merchant collected.
   *
   * An earlier version asserted this through an `idempotencyKey` the relay
   * sent. `SendNotificationDto` has no such field, so nothing was ever reading
   * it: the test was checking that the relay talks to itself consistently.
   * Asserting the *outcome* — two distinct notifications arrive — is the claim
   * that was meant, and it holds however de-duplication is done later.
   */
  it('sends two notifications for two events about one card', async () => {
    const cardId = newUserId();
    const userId = newUserId();
    await enqueue(Topics.card.authApproved, { userId, cardId });
    await enqueue(Topics.card.captured, { userId, cardId });

    await relay.drain();

    expect(sink.received).toHaveLength(2);
    const templates = sink.received.map((r) => r.body.templateKey);
    expect(new Set(templates)).toEqual(new Set(['card.authorized', 'card.captured']));
    for (const r of sink.received) {
      expect((r.body.vars as Record<string, unknown>).cardId).toBe(cardId);
    }
  });

  it('marks a topic nobody needs to hear about as published, not failed', async () => {
    // `card.created` has no template on purpose: it announces something the user
    // is looking at the moment it happens.
    const row = await enqueue(Topics.card.created, { userId: newUserId(), cardId: newUserId() });

    const result = await relay.drain();
    expect(result.published).toBe(1);
    expect(result.failed).toBe(0);
    expect(sink.received).toHaveLength(0);

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
  });

  it('does not try to notify an event with no user on it', async () => {
    const row = await enqueue(Topics.card.captured, { cardId: newUserId() });

    const result = await relay.drain();
    expect(result.published).toBe(1);
    expect(sink.received).toHaveLength(0);

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
  });

  it('delivers every template the table declares', async () => {
    const userId = newUserId();
    const topics = [
      Topics.card.authApproved,
      Topics.card.authDeclined,
      Topics.card.captured,
      Topics.card.refunded,
      Topics.card.chargebackOpened,
      Topics.card.frozen,
      Topics.card.orderStatusChanged,
    ];
    for (const topic of topics) await enqueue(topic, { userId, cardId: newUserId() });

    await relay.drain();

    // Seven topics in, seven notifications out — and each with a distinct
    // template, because a table that maps two topics to one key would tell a
    // user the wrong thing happened.
    expect(sink.received).toHaveLength(topics.length);
    expect(new Set(sink.received.map((r) => r.body.templateKey)).size).toBe(topics.length);
  });
});

describe('failure', () => {
  it('records the error and leaves the row unpublished', async () => {
    fail(1, 503);
    const row = await enqueue(Topics.card.frozen, { userId: newUserId(), cardId: newUserId() });

    const result = await relay.drain();
    expect(result.failed).toBe(1);

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).toBeNull();
    expect(after.attempts).toBe(1);
    // The error is kept, because "it failed" is not a diagnosis.
    expect(after.lastError).toContain('503');
  });

  it('retries on the next drain, and succeeds once the sink recovers', async () => {
    fail(1, 500);
    const row = await enqueue(Topics.card.refunded, { userId: newUserId(), cardId: newUserId() });

    await relay.drain();
    await relay.drain();

    const [after] = await db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
    expect(after.lastError).toBeNull();
    expect(sink.received).toHaveLength(1);
  });

  /*
   * The dead-letter threshold.
   *
   * A permanently undeliverable row at the head of the queue would otherwise be
   * retried forever, and `drain()` takes the *oldest* fifty — so one poisoned
   * row starves every event behind it. Parking it after eight attempts is what
   * keeps the queue moving, and it is why `finfusion_card_outbox_dead_lettered`
   * has a threshold of 1 on the dashboard: any such row needs a person.
   *
   * That metric was named here before it existed. The comment was written in
   * P5.7 describing a gauge this service did not declare and no dashboard
   * charted — and the absence is not incidental to the 404 story above, it is
   * most of it. Both gauges and both delivery counters were added in P5.10, so
   * the sentence is now true.
   */
  it('stops retrying after the attempt limit', async () => {
    const row = await enqueue(Topics.card.captured, { userId: newUserId(), cardId: newUserId() });
    await db.db.update(outbox).set({ attempts: 8 }).where(eq(outbox.id, row.id));

    const result = await relay.drain();

    // Not picked up at all: the query excludes it.
    expect(result.published).toBe(0);
    expect(result.failed).toBe(0);
    expect(sink.received).toHaveLength(0);
  });

  it('a failing row does not block the ones behind it', async () => {
    const userId = newUserId();
    fail(1, 503);
    await enqueue(Topics.card.frozen, { userId, cardId: newUserId() });
    await enqueue(Topics.card.captured, { userId, cardId: newUserId() });

    const result = await relay.drain();

    // One failed, one delivered, in the same pass. A loop that aborted on the
    // first error would deliver nothing.
    expect(result.failed).toBe(1);
    expect(result.published).toBe(1);
  });
});
