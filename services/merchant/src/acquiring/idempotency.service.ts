import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { DomainError, ErrorCode, type ErrorCodeValue, type ErrorDetail } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { apiIdempotency, type KeyMode } from '../db/schema.js';

const KEY_SHAPE = /^[A-Za-z0-9._:-]{8,255}$/;
export const IDEMPOTENCY_RETENTION_HOURS = 24;

interface StoredError {
  error: { code: string; message: string; details?: ErrorDetail[] };
}

/**
 * Server-API idempotency (P06 §API: "Idempotency on charge/refund").
 *
 * A merchant's backend that times out waiting for `POST /payments/charge` does
 * not know whether the customer was charged. Retrying with the same
 * `Idempotency-Key` and body returns the first answer — success or refusal —
 * instead of charging again. The same key with a different body is a 409: it
 * is a bug in the caller, and guessing which request they meant would be a
 * second one.
 *
 * Only answers are stored. An outage (anything that is not a `DomainError`)
 * releases the key, so the retry actually runs — the work underneath is itself
 * idempotent on its own ids, which is what makes releasing safe.
 */
@Injectable()
export class ApiIdempotencyService {
  constructor(@Inject(DB) private readonly handle: MerchantDb) {}

  private get db() {
    return this.handle.db;
  }

  async run<T>(
    scope: { merchantId: string; mode: KeyMode; route: string },
    key: string | undefined,
    body: unknown,
    work: () => Promise<T>,
    opts: { required: boolean },
  ): Promise<T> {
    if (!key) {
      if (opts.required) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Send an Idempotency-Key header, so a retry cannot charge twice.', [
          { field: 'idempotency-key', issue: 'required' },
        ]);
      }
      return work();
    }
    if (!KEY_SHAPE.test(key)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Idempotency-Key must be 8–255 characters of letters, digits and . _ : -', [
        { field: 'idempotency-key', issue: 'malformed' },
      ]);
    }
    const fingerprint = createHash('sha256').update(stableJson(body)).digest('hex');
    const where = and(
      eq(apiIdempotency.merchantId, scope.merchantId),
      eq(apiIdempotency.mode, scope.mode),
      eq(apiIdempotency.route, scope.route),
      eq(apiIdempotency.key, key),
    );

    const claimed = await this.db
      .insert(apiIdempotency)
      .values({ ...scope, key, fingerprint })
      .onConflictDoNothing()
      .returning({ key: apiIdempotency.key });

    if (claimed.length === 0) {
      const [prior] = await this.db.select().from(apiIdempotency).where(where).limit(1);
      if (!prior) return this.run(scope, key, body, work, opts);
      if (prior.fingerprint !== fingerprint) {
        throw new DomainError(ErrorCode.IDEMPOTENCY_CONFLICT, 'This Idempotency-Key was used with a different request.', [
          { field: 'idempotency-key', issue: 'reused_with_different_body' },
        ]);
      }
      if (prior.statusCode === null) {
        throw new DomainError(ErrorCode.CONFLICT, 'A request with this Idempotency-Key is still being processed. Retry shortly.', [
          { field: 'idempotency-key', issue: 'in_progress' },
        ]);
      }
      if (prior.statusCode >= 400) {
        const stored = prior.response as StoredError;
        throw new DomainError(stored.error.code as ErrorCodeValue, stored.error.message, stored.error.details);
      }
      return prior.response as T;
    }

    try {
      const result = await work();
      await this.db
        .update(apiIdempotency)
        .set({ statusCode: 200, response: JSON.parse(JSON.stringify(result)) as object })
        .where(where);
      return result;
    } catch (e) {
      // A refusal about the *caller* — a step-up not yet given — is not the
      // request's answer: the same request, retried once the person has
      // confirmed it is them, must run. Storing it would replay the 403 forever.
      if (e instanceof DomainError && e.code !== ErrorCode.SERVICE_UNAVAILABLE && e.code !== ErrorCode.INTERNAL && e.code !== ErrorCode.STEP_UP_REQUIRED) {
        const stored: StoredError = { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } };
        await this.db.update(apiIdempotency).set({ statusCode: 400, response: stored }).where(where);
      } else {
        await this.db.delete(apiIdempotency).where(and(where, isNull(apiIdempotency.statusCode)));
      }
      throw e;
    }
  }

  /** Drops answers older than the retention window. */
  async sweep(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - IDEMPOTENCY_RETENTION_HOURS * 3_600_000);
    const gone = await this.db.delete(apiIdempotency).where(lt(apiIdempotency.createdAt, cutoff)).returning({ key: apiIdempotency.key });
    return gone.length;
  }
}

/** JSON with object keys sorted, so `{a,b}` and `{b,a}` are the same request. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}
