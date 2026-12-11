import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { createRedis, type Redis } from '@finfusion/platform';

/**
 * Redis cache for the FX hot path (M02 §1/§4).
 *
 * Two distinct jobs:
 *  - **rate cache** — the rate board renders 13 pairs × 20 sample points on
 *    every poll from several clients at once. The engine is deterministic and
 *    cheap, but recomputing it per request is wasted work; a 1-second TTL
 *    absorbs bursts without ever showing a visibly stale rate.
 *  - **quote store** — quotes have a hard 30-second life, which is exactly what
 *    a TTL key is for. Redis is the *read* path for "is this quote still live";
 *    **Postgres remains the durable record** so a Redis restart can never lose
 *    or resurrect a quote. The DB is always re-checked before money moves.
 *
 * Every method degrades to a miss if Redis is unreachable. A cache outage must
 * slow the system down, never change what it computes.
 */
@Injectable()
export class FxCache implements OnModuleDestroy {
  private readonly logger = new Logger(FxCache.name);
  private readonly client: Redis | null;
  private healthy = false;
  private warned = false;

  constructor() {
    let client: Redis | null;
    try {
      client = createRedis();
      client.on('ready', () => {
        this.healthy = true;
        this.warned = false;
        this.logger.log('FX cache connected');
      });
      client.on('error', (e: Error) => {
        this.healthy = false;
        if (!this.warned) {
          this.warned = true;
          this.logger.warn(`FX cache unavailable, falling through to compute/DB: ${e.message}`);
        }
      });
    } catch (e) {
      client = null;
      this.logger.warn(`FX cache disabled: ${(e as Error).message}`);
    }
    this.client = client;
  }

  onModuleDestroy(): void {
    this.client?.disconnect();
  }

  get isHealthy(): boolean {
    return this.healthy;
  }

  private async get(key: string): Promise<string | null> {
    if (!this.client || !this.healthy) return null;
    try {
      return await this.client.get(key);
    } catch {
      return null;
    }
  }

  private async setEx(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (!this.client || !this.healthy) return;
    try {
      await this.client.set(key, value, 'EX', Math.max(1, Math.ceil(ttlSeconds)));
    } catch {
      /* cache writes are best-effort by design */
    }
  }

  // --- Rate cache ----------------------------------------------------------

  private rateKey(from: string, to: string, bucket: number): string {
    return `fx:rate:${from}:${to}:${bucket}`;
  }

  /**
   * Memoize one rate for `ttlSeconds`, bucketed by wall clock.
   *
   * `compute` receives the **bucket start time**, not `Date.now()`. That is the
   * whole trick: two concurrent misses (a cache stampede, or a cold cache, or
   * Redis being down entirely) both evaluate the engine at the same instant and
   * therefore produce byte-identical rates. The cache is then purely a latency
   * optimisation and can never change the answer — without this, two users
   * quoting the same pair in the same second would see rates differing in the
   * 8th decimal purely by scheduling luck.
   */
  async rate(
    from: string,
    to: string,
    ttlSeconds: number,
    compute: (at: Date) => string,
  ): Promise<string> {
    const windowMs = ttlSeconds * 1000;
    const bucket = Math.floor(Date.now() / windowMs);
    const key = this.rateKey(from, to, bucket);
    const hit = await this.get(key);
    if (hit) return hit;
    const value = compute(new Date(bucket * windowMs));
    await this.setEx(key, value, ttlSeconds * 2); // survive the bucket boundary
    return value;
  }

  // --- Quote store ---------------------------------------------------------

  private quoteKey(id: string): string {
    return `fx:quote:${id}`;
  }

  /** Mirror a quote with a TTL matching its life, so expiry is automatic. */
  async putQuote(id: string, payload: unknown, ttlSeconds: number): Promise<void> {
    await this.setEx(this.quoteKey(id), JSON.stringify(payload), ttlSeconds);
  }

  /**
   * Fast liveness check. `null` means "unknown" (miss or cache down) — the
   * caller must then consult Postgres. It never means "expired".
   */
  async getQuote<T>(id: string): Promise<T | null> {
    const raw = await this.get(this.quoteKey(id));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  /** Drop a quote the moment it is consumed, so a replay can't hit a warm key. */
  async dropQuote(id: string): Promise<void> {
    if (!this.client || !this.healthy) return;
    try {
      await this.client.del(this.quoteKey(id));
    } catch {
      /* best effort */
    }
  }
}
