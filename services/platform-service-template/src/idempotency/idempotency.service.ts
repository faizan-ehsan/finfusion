import { Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DomainError, ErrorCode } from '@finfusion/dto';

interface StoredResult {
  status: number;
  body: unknown;
}

/**
 * Redis-backed idempotency for money-mutating endpoints (api-standards §2).
 * First request for a key runs and its result is stored; replays return the
 * stored result instead of re-executing. A short-lived lock prevents a
 * concurrent duplicate from executing before the first completes.
 */
@Injectable()
export class IdempotencyService {
  private readonly logger = new Logger(IdempotencyService.name);
  private readonly ttlSeconds = 24 * 60 * 60;

  constructor(private readonly redis: Redis) {}

  private resultKey(scope: string, key: string): string {
    return `idem:${scope}:${key}:result`;
  }

  private lockKey(scope: string, key: string): string {
    return `idem:${scope}:${key}:lock`;
  }

  /**
   * Execute `work` at most once per (scope, key). Returns the stored result on
   * replay. Throws IDEMPOTENCY_CONFLICT if a concurrent request holds the lock.
   */
  async run<T extends StoredResult>(scope: string, key: string, work: () => Promise<T>): Promise<T> {
    const cached = await this.redis.get(this.resultKey(scope, key));
    if (cached) return JSON.parse(cached) as T;

    const locked = await this.redis.set(this.lockKey(scope, key), '1', 'EX', 60, 'NX');
    if (locked !== 'OK') {
      throw new DomainError(ErrorCode.IDEMPOTENCY_CONFLICT, 'A request with this idempotency key is already in progress.');
    }

    try {
      const result = await work();
      await this.redis.set(this.resultKey(scope, key), JSON.stringify(result), 'EX', this.ttlSeconds);
      return result;
    } finally {
      await this.redis.del(this.lockKey(scope, key)).catch((e: unknown) => this.logger.warn(e));
    }
  }
}
