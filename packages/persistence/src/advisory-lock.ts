import type postgres from 'postgres';

/**
 * A Postgres session-level advisory lock that is taken and released on **the
 * same connection**.
 *
 * ## Why this exists
 *
 * Session advisory locks belong to the connection that took them. Every leader
 * lock in this platform was taken as
 *
 *     await db.execute(sql`SELECT pg_try_advisory_lock(${KEY})`)
 *     … work …
 *     await db.execute(sql`SELECT pg_advisory_unlock(${KEY})`)
 *
 * through a pool of ten. Nothing makes those two calls share a connection. When
 * they did not, the unlock ran on a connection that did not own the lock,
 * returned `false` with a WARNING nobody logged, and the lock stayed with an idle
 * pooled connection for the life of the process. From then on a tick could only
 * run when the pool happened to hand it *that* connection (the lock is
 * re-entrant for its owner); every other tick found the lock taken and skipped.
 *
 * Correctness survived — every job is guarded by conditional updates, and the
 * comments on them say so. Liveness did not. P5.10 measured it: a card event
 * written at 09:10:39 was relayed at 09:12:13, **93 seconds** later, by a relay
 * that ticks every five seconds and had nothing else queued. The same pattern was
 * in the card jobs, seven payments jobs and the migration runner — which is a
 * better explanation for Phase 4's "a walk that waits on a worker is flaky" than
 * anything recorded at the time.
 *
 * ## How
 *
 * `reserve()` takes a connection out of the pool for as long as the lock is
 * held, the lock is taken and released on it, and it goes back afterwards. The
 * work itself still runs on the pool — the reserved connection only *holds* the
 * lock — so a job keeps its full pool minus one.
 *
 * A lock that is not obtained returns its connection immediately; a pool of ten
 * is not starved by instances that lost the race.
 */
export class AdvisoryLock {
  private held: postgres.ReservedSql | null = null;

  /**
   * @param client  the pool — a thunk, so a class can build this in a field
   *                initialiser before its constructor has assigned the handle
   * @param key     the lock id; cast to `bigint` in SQL, so keys above 2^31
   *                (the payments jobs use 0xf1f0…) are unambiguous
   */
  constructor(
    private readonly client: () => postgres.Sql,
    private readonly key: number,
  ) {}

  /** Whether this instance currently holds the lock. */
  get isHeld(): boolean {
    return this.held !== null;
  }

  /**
   * Try once, without waiting. `true` means the lock is held on a reserved
   * connection until `release()`; `false` means another holder has it.
   */
  async tryAcquire(): Promise<boolean> {
    if (this.held) return true;

    const conn = await this.client().reserve();
    let locked = false;
    try {
      const rows = await conn<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_lock(${this.key}::bigint) AS locked
      `;
      locked = rows[0]?.locked === true;
    } finally {
      if (!locked) conn.release();
    }
    if (locked) this.held = conn;
    return locked;
  }

  /**
   * Release on the connection that took it, then return that connection to the
   * pool. Safe to call when not held.
   */
  async release(): Promise<void> {
    const conn = this.held;
    if (!conn) return;
    this.held = null;
    try {
      await conn`SELECT pg_advisory_unlock(${this.key}::bigint)`;
    } finally {
      conn.release();
    }
  }
}

/**
 * Run `fn` while holding a *blocking* session lock, taken and released on one
 * reserved connection. For the migration runner, which must wait its turn rather
 * than skip.
 */
export async function withBlockingAdvisoryLock<T>(
  client: postgres.Sql,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const conn = await client.reserve();
  try {
    await conn`SELECT pg_advisory_lock(hashtext(${key}))`;
    try {
      return await fn();
    } finally {
      await conn`SELECT pg_advisory_unlock(hashtext(${key}))`;
    }
  } finally {
    conn.release();
  }
}
