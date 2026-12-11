import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { desc, gt } from 'drizzle-orm';
import { harness, newUserId, type Harness } from './harness.js';
import { outbox } from '../../db/schema.js';
import { TOPICS } from '../../events/envelope.js';
import { validateEvent } from '../../events/contracts.js';

/**
 * The other half of the contract test: `contracts.spec.ts` proves the schemas
 * reject bad shapes; this proves the *real producers* emit shapes that satisfy
 * them. A schema nobody validates against is just a document.
 */
let h: Harness;
let startedAt: Date;

beforeAll(async () => {
  h = await harness();
  startedAt = new Date();
}, 60_000);
afterAll(async () => {
  await h.close();
});

async function eventsSince(): Promise<Array<{ topic: string; payload: unknown }>> {
  return (await h.db.db
    .select({ topic: outbox.topic, payload: outbox.payload })
    .from(outbox)
    .where(gt(outbox.createdAt, startedAt))
    .orderBy(desc(outbox.createdAt)));
}

describe('real producers satisfy the published contracts', () => {
  it('emits contract-valid events across the whole money surface', async () => {
    const userId = newUserId();

    // Exercise every producer: funding (S1 + demo_funded), wallet open/close,
    // quote issue, convert, and the ledger postings underneath all of them.
    await h.funding.fund(userId);
    await h.wallets.open(userId, 'GBP');
    await h.wallets.close(userId, 'GBP');

    const quote = await h.fx.quote(userId, 'USD', 'PKR', '10');
    await h.fx.convert(userId, quote.id, `contract-${Math.random()}`);

    const produced = await eventsSince();
    expect(produced.length).toBeGreaterThan(0);

    const failures: string[] = [];
    for (const row of produced) {
      const result = validateEvent(row.topic, row.payload);
      if (!result.ok) {
        failures.push(`${row.topic} failed at ${result.where}: ${JSON.stringify(result.error).slice(0, 300)}`);
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  }, 90_000);

  it('produced every topic the money surface is responsible for', async () => {
    const produced = new Set((await eventsSince()).map((r) => r.topic));
    // ledger.invariant.breached is an alarm — it must NOT fire in a healthy run,
    // so it is deliberately excluded from the expected set.
    const expected = [
      TOPICS.ledgerEntryPosted,
      TOPICS.walletOpened,
      TOPICS.walletClosed,
      TOPICS.fxQuoteIssued,
      TOPICS.fxConverted,
      TOPICS.walletDemoFunded,
    ];
    const missing = expected.filter((t) => !produced.has(t));
    expect(missing, `never produced: ${missing.join(', ')}`).toEqual([]);
  }, 90_000);

  it('does not emit the invariant-breach alarm on a healthy ledger', async () => {
    await h.invariant.run();
    expect(h.invariant.lastResult.ok).toBe(true);
    const produced = new Set((await eventsSince()).map((r) => r.topic));
    expect(produced.has(TOPICS.ledgerInvariantBreached)).toBe(false);
  }, 60_000);

  it('never emits an uncatalogued topic', async () => {
    const known = new Set<string>(Object.values(TOPICS));
    const rogue = [...new Set((await eventsSince()).map((r) => r.topic))].filter((t) => !known.has(t));
    expect(rogue, `uncatalogued: ${rogue.join(', ')}`).toEqual([]);
  }, 60_000);
});
