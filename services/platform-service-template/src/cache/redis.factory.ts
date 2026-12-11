// ioredis ships as CJS `export =`, so under NodeNext the class lives on the
// namespace's `default` rather than being callable directly.
import * as IORedisNS from 'ioredis';
import type { Redis, RedisOptions } from 'ioredis';

const IORedis = ((IORedisNS as unknown as { default?: unknown }).default ??
  IORedisNS) as new (url: string, options?: RedisOptions) => Redis;

/**
 * Single place where a Redis connection is constructed.
 *
 * Services call this instead of depending on ioredis directly, so the client
 * library is swappable and connection defaults (retry policy, offline queue)
 * stay consistent across the platform.
 *
 * Defaults are chosen for **cache** use: fail fast rather than queue, because a
 * cache that blocks is worse than a cache that misses.
 */
export function createRedis(url?: string, overrides: RedisOptions = {}): Redis {
  const target = url ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
  return new IORedis(target, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (times: number) => Math.min(times * 500, 5_000),
    ...overrides,
  });
}
