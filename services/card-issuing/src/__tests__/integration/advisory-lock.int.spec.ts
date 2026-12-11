import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdvisoryLock } from '@finfusion/persistence';
import { cardsDb, closeCardsDb, type CardsDb } from './harness.js';

/**
 * `AdvisoryLock` from `@finfusion/persistence`, against real Postgres.
 *
 * Lives here because this service has the database harness; the class is used
 * by every relay and job in card-issuing and payments.
 *
 * ## What went wrong, reproduced rather than described
 *
 * Every leader lock in the platform was taken and released as two separate pool
 * calls. Session advisory locks belong to a connection, and a pool of ten does
 * not promise the two calls the same one. The first test below makes that
 * happen deliberately: lock on connection A, unlock on connection B. The unlock
 * returns `false`, and the lock is still held — by an idle connection, forever.
 *
 * On the live stack that meant a relay ticking every five seconds could only run
 * when the pool happened to return the one connection holding its lock. P5.10
 * measured a card event relayed 93 seconds after it was written, with nothing
 * else queued.
 */

let db: CardsDb;

beforeAll(async () => {
  db = await cardsDb();
}, 60_000);

afterAll(async () => {
  await closeCardsDb();
});

/** A key no running process uses, so the stack and other specs cannot collide. */
const freshKey = () => 0x7e570000 + Math.floor(Math.random() * 0xffff);

async function heldBySomeone(key: number): Promise<boolean> {
  const rows = (await db.client`
    SELECT count(*)::int AS n FROM pg_locks
     WHERE locktype = 'advisory' AND granted
       AND ((classid::bigint << 32) | objid::bigint) = ${key}::bigint
  `) as unknown as Array<{ n: number }>;
  return (rows[0]?.n ?? 0) > 0;
}

describe('the bug this class exists for', () => {
  it('unlocking on a different connection leaves the lock held', async () => {
    const key = freshKey();
    const a = await db.client.reserve();
    const b = await db.client.reserve();
    try {
      await a`SELECT pg_try_advisory_lock(${key}::bigint)`;

      const [unlocked] =
        (await b`SELECT pg_advisory_unlock(${key}::bigint) AS ok`) as unknown as Array<{
          ok: boolean;
        }>;
      // Postgres refuses: B does not own it. With the old code this `false` was
      // never read, and nothing was logged.
      expect(unlocked.ok).toBe(false);
      expect(await heldBySomeone(key)).toBe(true);
    } finally {
      await a`SELECT pg_advisory_unlock(${key}::bigint)`;
      a.release();
      b.release();
    }
  });
});

describe('AdvisoryLock', () => {
  it('releases on the connection that took it', async () => {
    const key = freshKey();
    const lock = new AdvisoryLock(() => db.client, key);

    expect(await lock.tryAcquire()).toBe(true);
    expect(await heldBySomeone(key)).toBe(true);

    await lock.release();
    expect(await heldBySomeone(key)).toBe(false);
  });

  it('excludes a second holder until released', async () => {
    const key = freshKey();
    const first = new AdvisoryLock(() => db.client, key);
    const second = new AdvisoryLock(() => db.client, key);

    expect(await first.tryAcquire()).toBe(true);
    expect(await second.tryAcquire()).toBe(false);

    await first.release();
    expect(await second.tryAcquire()).toBe(true);
    await second.release();
  });

  it('a lost race gives its connection straight back', async () => {
    const key = freshKey();
    const holder = new AdvisoryLock(() => db.client, key);
    await holder.tryAcquire();
    try {
      // Twenty losers against a pool of ten. If a failed attempt kept its
      // reserved connection, the pool would be exhausted and this would hang.
      const losers = Array.from({ length: 20 }, () => new AdvisoryLock(() => db.client, key));
      const results = await Promise.all(losers.map((l) => l.tryAcquire()));
      expect(results.every((r) => r === false)).toBe(true);

      const [ping] = (await db.client`SELECT 1 AS one`) as unknown as Array<{ one: number }>;
      expect(ping.one).toBe(1);
    } finally {
      await holder.release();
    }
  });

  it('a hundred acquire/release cycles leave nothing behind', async () => {
    const key = freshKey();
    const lock = new AdvisoryLock(() => db.client, key);
    for (let i = 0; i < 100; i++) {
      expect(await lock.tryAcquire()).toBe(true);
      await lock.release();
    }
    // The old pattern, run this many times through a pool of ten, leaks with
    // near certainty. This asserts the property the relay depends on.
    expect(await heldBySomeone(key)).toBe(false);
  });

  it('release when not held is harmless', async () => {
    const lock = new AdvisoryLock(() => db.client, freshKey());
    await expect(lock.release()).resolves.toBeUndefined();
  });
});
