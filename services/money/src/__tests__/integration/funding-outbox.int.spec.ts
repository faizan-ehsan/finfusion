import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, isNull } from 'drizzle-orm';
import { harness, newUserId, type Harness } from './harness.js';
import { coa } from '../../ledger/coa.js';
import { outbox } from '../../db/schema.js';
import { TOPICS, envelope } from '../../events/envelope.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 60_000);
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Captures fetch calls the relay makes, and controls what the sink returns. */
function stubSink(status = 201) {
  const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    calls.push({
      url: String(url),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    return new Response(status < 400 ? '{}' : 'sink down', { status });
  });
  return calls;
}

/**
 * Drains the outbox. The relay processes a bounded batch per tick, and the dev
 * database accumulates a backlog across runs, so a fixed number of ticks is
 * flaky — this keeps ticking until the row under test is published (or a hard
 * cap is hit, so a genuine failure still fails fast).
 */
async function drainUntilPublished(rowId: string, maxTicks = 40): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const [row] = await h.db.db.select().from(outbox).where(eq(outbox.id, rowId));
    if (row?.publishedAt) return;
    await h.relay['tick']();
  }
}

/** Drains a fixed number of batches, for cases with no specific target row. */
async function drain(times = 3) {
  for (let i = 0; i < times; i++) await h.relay['tick']();
}

describe('FundingService', () => {
  it('grants every configured asset exactly once', async () => {
    const userId = newUserId();
    const { funded } = await h.funding.fund(userId);
    expect(funded.length).toBeGreaterThanOrEqual(5);

    const usd = funded.find((f) => f.asset === 'USD');
    expect(usd).toBeTruthy();
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(
      BigInt(Math.round(Number(usd!.amount) * 100)),
    );
  }, 60_000);

  it('is idempotent — a second approval grants nothing further', async () => {
    const userId = newUserId();
    await h.funding.fund(userId);
    const before = await h.ledger.accountBalance(coa.user(userId, 'USD').code);

    const second = await h.funding.fund(userId);
    expect(second.funded).toEqual([]);
    expect(await h.ledger.accountBalance(coa.user(userId, 'USD').code)).toBe(before);
  }, 60_000);

  it('opens a wallet row for each granted asset', async () => {
    const userId = newUserId();
    await h.funding.fund(userId);
    const list = await h.wallets.list(userId);
    expect(list.filter((w) => Number(w.available) > 0).length).toBeGreaterThanOrEqual(5);
  }, 60_000);

  it('writes a wallet.demo_funded event only when something was actually granted', async () => {
    const userId = newUserId();
    await h.funding.fund(userId);
    const first = await h.db.db
      .select()
      .from(outbox)
      .where(eq(outbox.topic, 'wallet.demo_funded'));
    // The row's `payload` column now holds the full event envelope, so the
    // business fields sit one level down under `payload.payload`.
    const forUser = (rows: Array<{ payload: unknown }>) =>
      rows.filter(
        (r) => ((r.payload as { payload?: { userId?: string } }).payload ?? {}).userId === userId,
      );

    expect(forUser(first).length).toBe(1);

    await h.funding.fund(userId); // replay grants nothing
    const after = await h.db.db.select().from(outbox).where(eq(outbox.topic, 'wallet.demo_funded'));
    expect(forUser(after).length).toBe(1);
  }, 60_000);

  it('leaves the ledger balanced', async () => {
    await h.funding.fund(newUserId());
    await h.invariant.run();
    expect(h.invariant.lastResult.ok).toBe(true);
  }, 60_000);
});

describe('OutboxRelay', () => {
  it('delivers a user-addressed event to the notification sink and marks it published', async () => {
    const userId = newUserId();
    const [row] = await h.db.db
      .insert(outbox)
      .values({
        topic: TOPICS.fxAlertTriggered,
        payload: envelope({
          type: TOPICS.fxAlertTriggered,
          aggregateId: 'alert-1',
          actor: userId,
          payload: { userId, pair: 'USD/PKR', rate: '280.00', threshold: '250', direction: 'above' },
        }),
      })
      .returning();

    const calls = stubSink();
    await drainUntilPublished(row.id);

    const sent = calls.find((c) => (c.body as { userId?: string })?.userId === userId);
    expect(sent, 'relay did not call the notification sink').toBeTruthy();
    expect(sent!.url).toContain('/notifications/send');
    expect((sent!.body as { templateKey: string }).templateKey).toBe('fx.alert.triggered');
    // Must authenticate as a service, never as a user.
    expect(sent!.headers['x-internal-key']).toBeTruthy();

    const [after] = await h.db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
  }, 60_000);

  it('renders the auto-convert template with the amounts from the payload', async () => {
    const userId = newUserId();
    const [row] = await h.db.db.insert(outbox).values({
      topic: TOPICS.fxConverted,
      payload: envelope({
        type: TOPICS.fxConverted,
        aggregateId: 'quote-1',
        actor: userId,
        payload: {
          auto: true,
          userId,
          fromAsset: 'USD',
          toAsset: 'PKR',
          fromAmount: '10.00',
          toAmount: '2760.00',
          rate: '278.00',
        },
      }),
    }).returning();

    const calls = stubSink();
    await drainUntilPublished(row.id);

    const sent = calls.find((c) => (c.body as { userId?: string })?.userId === userId)!;
    const vars = (sent.body as { vars: Record<string, string> }).vars;
    expect(vars.fromAsset).toBe('USD');
    expect(vars.toAmount).toBe('2760.00');
  }, 60_000);

  it('does NOT notify for a manual conversion — the user already saw a receipt', async () => {
    const userId = newUserId();
    const [row] = await h.db.db
      .insert(outbox)
      .values({
        topic: TOPICS.fxConverted,
        payload: envelope({
          type: TOPICS.fxConverted,
          aggregateId: 'quote-manual',
          actor: userId,
          payload: { auto: false, userId, fromAsset: 'USD', toAsset: 'PKR' },
        }),
      })
      .returning();

    const calls = stubSink();
    await drainUntilPublished(row.id);

    expect(calls.filter((c) => (c.body as { userId?: string })?.userId === userId)).toEqual([]);
    // Still acked, so it can't jam the queue behind it.
    const [after] = await h.db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
  }, 60_000);

  it('acks an event with no subscriber instead of jamming the queue behind it', async () => {
    // Enveloped, even though this test is only about acking an unsubscribed
    // topic. An earlier version wrote a bare payload here, and because these
    // specs run against the shared dev database those rows sat in the outbox
    // and made `scripts/verify-api-standards.js` intermittently report a
    // producer that skips the envelope. There was no such producer — the test
    // was the producer. A verification script that cries wolf is worse than
    // none, so test fixtures conform to the contract like everything else.
    const [row] = await h.db.db
      .insert(outbox)
      .values({
        topic: TOPICS.ledgerEntryPosted,
        payload: envelope({
          type: TOPICS.ledgerEntryPosted,
          aggregateId: 'entry-x',
          payload: { entryId: 'x', type: 'demo_funding' },
        }),
      })
      .returning();

    stubSink();
    await drainUntilPublished(row.id);

    const [after] = await h.db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).not.toBeNull();
  }, 60_000);

  it('records the failure and leaves the row unpublished when the sink is down', async () => {
    const userId = newUserId();
    const [row] = await h.db.db
      .insert(outbox)
      .values({
        topic: TOPICS.fxAlertTriggered,
        payload: envelope({
          type: TOPICS.fxAlertTriggered,
          aggregateId: 'alert-down',
          actor: userId,
          payload: { userId, pair: 'USD/PKR', rate: '1', threshold: '1', direction: 'above' },
        }),
      })
      .returning();

    stubSink(503);
    // Tick until this row has actually been attempted (there may be a backlog
    // ahead of it), then assert it recorded the failure rather than publishing.
    for (let i = 0; i < 40; i++) {
      const [r] = await h.db.db.select().from(outbox).where(eq(outbox.id, row.id));
      if (r.attempts > 0) break;
      await h.relay['tick']();
    }

    const [after] = await h.db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after.publishedAt).toBeNull();
    expect(after.attempts).toBeGreaterThan(0);
    expect(after.lastError).toMatch(/503/);

    // And it recovers once the sink is healthy again.
    stubSink(201);
    await drainUntilPublished(row.id, 60);
    const [recovered] = await h.db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(recovered.publishedAt).not.toBeNull();
    expect(recovered.lastError).toBeNull();
  }, 60_000);

  it('never re-delivers an already published row', async () => {
    const userId = newUserId();
    const [row] = await h.db.db
      .insert(outbox)
      .values({
        topic: TOPICS.fxAlertTriggered,
        payload: envelope({
          type: TOPICS.fxAlertTriggered,
          aggregateId: 'alert-once',
          actor: userId,
          payload: { userId, pair: 'USD/PKR', rate: '1', threshold: '1', direction: 'above' },
        }),
      })
      .returning();
    stubSink();
    await drainUntilPublished(row.id);

    const second = stubSink();
    await drain();
    expect(second.filter((c) => (c.body as { userId?: string })?.userId === userId)).toEqual([]);
  }, 60_000);

  it('leaves no pending rows behind after a healthy drain', async () => {
    stubSink();
    await drain(6);
    const pending = await h.db.db.select().from(outbox).where(isNull(outbox.publishedAt));
    // Only rows parked after exhausting retries may remain.
    expect(pending.every((r) => r.attempts >= 8)).toBe(true);
  }, 60_000);
});

describe('FxCache', () => {
  it('returns the same rate for repeated calls inside one bucket', async () => {
    const compute = vi.fn((at: Date) => String(1 + at.getTime() % 7));
    const a = await h.cache.rate('AAA', 'BBB', 1, compute);
    const b = await h.cache.rate('AAA', 'BBB', 1, compute);
    expect(a).toBe(b);
  });

  it('computes at the bucket start, so a cold cache gives the same answer as a warm one', async () => {
    // This is the property that makes the cache safe: it can only change
    // latency, never the quoted number.
    const seen: number[] = [];
    const compute = (at: Date) => {
      seen.push(at.getTime());
      return '1.23';
    };
    await h.cache.rate('CCC', 'DDD', 1, compute);
    await h.cache.rate('CCC', 'DDD', 1, compute);
    for (const t of seen) expect(t % 1000).toBe(0);
  });

  it('stores and drops a quote', async () => {
    const id = `q-${Math.random()}`;
    await h.cache.putQuote(id, { hello: 'world' }, 30);
    expect(await h.cache.getQuote<{ hello: string }>(id)).toEqual({ hello: 'world' });
    await h.cache.dropQuote(id);
    expect(await h.cache.getQuote(id)).toBeNull();
  });

  it('reports a miss (never an expiry) for an unknown quote', async () => {
    expect(await h.cache.getQuote('does-not-exist')).toBeNull();
  });
});
