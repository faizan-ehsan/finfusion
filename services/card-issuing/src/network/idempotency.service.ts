import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { and, eq, lt, sql } from 'drizzle-orm';
import {
  DomainError,
  ErrorCode,
  ErrorHttpStatus,
  type ErrorCodeValue,
  type ErrorDetail,
} from '@finfusion/dto';
import { DB, type CardDb } from '../db/db.module.js';
import { idempotencyKeys } from '../db/schema.js';

/**
 * `Idempotency-Key` for the card network's money routes.
 *
 * ## Why
 *
 * Shared Context line 9: "idempotency keys on all money endpoints". Payments has
 * had them since M03. The card network shipped without, and its failure mode is
 * specific: every one of authorize / capture / refund / chargeback mints a fresh
 * row id per request, and the ledger keys its postings on that id — so the
 * ledger's own dedupe never engages. A network that retries a timed-out
 * authorization places a **second hold**; a retried partial capture, refund or
 * dispute moves money a second time, bounded only by what is left to move.
 *
 * ## What
 *
 * The first request with a key claims it and runs. Its answer is stored — a
 * success *or* a final refusal — and every later request with the same key gets
 * that answer back without running anything:
 *
 * - **Success** replays the stored body with `replayed: true`, the same flag the
 *   payments service puts on a replayed P2P send.
 * - **A 4xx** replays as the same error. A declined authorization is a final
 *   answer; re-running the controls on a retry could approve what was refused a
 *   second ago, because a daily limit's window moved.
 * - **A 5xx is not stored.** The claim is released so the retry runs again —
 *   the Stripe convention, and the right one when the failure was ours.
 *
 * Refused outright, never run:
 *
 * - the same key with a **different body** — a client bug, and answering it with
 *   the first body's result would be a quiet lie about what happened;
 * - the same key **while the first is still running** — two concurrent
 *   executions of one key is the exact double-move this exists to prevent.
 *
 * ## The key is required
 *
 * As on `POST /payments/p2p`, and for the reason that route gives: a
 * server-minted fallback would turn every network retry into a second payment,
 * which is the bug being fixed. Keys are scoped per caller and per route.
 *
 * ## One residual, stated rather than hidden
 *
 * If the process dies after the money moved and before the answer is stored,
 * the claim stays in flight and retries are refused as "in progress" until the
 * 24-hour sweep. That fails in the safe direction — no second movement — at the
 * cost of a key that cannot be completed. A client recovers by reading the card's
 * transactions, which is what a real acquirer does after an unknown outcome.
 */
export type IdempotentRoute = 'authorize' | 'capture' | 'void' | 'refund' | 'chargeback';

export const IDEMPOTENCY_RETENTION_HOURS = 24;

/** Printable, header-safe, long enough not to collide by accident. */
const KEY_SHAPE = /^[A-Za-z0-9._:-]{8,255}$/;

type Stored =
  | { kind: 'ok'; body: unknown }
  | { kind: 'domain'; code: ErrorCodeValue; message: string; details?: ErrorDetail[] }
  | { kind: 'http'; status: number; body: string | Record<string, unknown> };

/**
 * JSON with keys sorted at every depth, so `{a,b}` and `{b,a}` fingerprint the
 * same. A client that rebuilds its body on retry should not be told it sent a
 * different request because an object literal was written in another order.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

export function fingerprint(body: unknown): string {
  return createHash('sha256').update(canonical(body)).digest('hex');
}

/** A refusal that is the final answer to this request, and so safe to replay. */
function asStored(e: unknown): Stored | null {
  if (e instanceof DomainError) {
    const status = ErrorHttpStatus[e.code] ?? 500;
    return status < 500
      ? { kind: 'domain', code: e.code, message: e.message, details: e.details }
      : null;
  }
  if (e instanceof HttpException) {
    const status = e.getStatus();
    const body = e.getResponse() as string | Record<string, unknown>;
    return status < 500 ? { kind: 'http', status, body } : null;
  }
  return null;
}

function statusOf(s: Stored): number {
  if (s.kind === 'ok') return 200;
  if (s.kind === 'http') return s.status;
  return ErrorHttpStatus[s.code] ?? 500;
}

@Injectable()
export class IdempotencyService {
  constructor(@Inject(DB) private readonly handle: CardDb) {}

  private get db() {
    return this.handle.db;
  }

  async run<T>(
    userId: string,
    route: IdempotentRoute,
    key: string | undefined,
    body: unknown,
    work: () => Promise<T>,
  ): Promise<T> {
    if (!key) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'An Idempotency-Key header is required on this route, so a retry cannot move money twice.',
        [{ field: 'idempotency-key', issue: 'required' }],
      );
    }
    if (!KEY_SHAPE.test(key)) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'Idempotency-Key must be 8–255 characters of letters, digits, and . _ : -',
        [{ field: 'idempotency-key', issue: 'malformed' }],
      );
    }

    const print = fingerprint(body);

    const claimed = await this.db
      .insert(idempotencyKeys)
      .values({ userId, route, key, fingerprint: print })
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key });

    if (claimed.length === 0) return this.replay<T>(userId, route, key, print);

    let result: T;
    try {
      result = await work();
    } catch (e) {
      const stored = asStored(e);
      if (stored) await this.complete(userId, route, key, stored);
      else await this.release(userId, route, key);
      throw e;
    }

    await this.complete(userId, route, key, { kind: 'ok', body: result });
    return result;
  }

  /** Deletes answers older than the retention window. Called by the card jobs tick. */
  async sweep(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - IDEMPOTENCY_RETENTION_HOURS * 3600 * 1000);
    const gone = await this.db
      .delete(idempotencyKeys)
      .where(lt(idempotencyKeys.createdAt, cutoff))
      .returning({ key: idempotencyKeys.key });
    return gone.length;
  }

  private async replay<T>(
    userId: string,
    route: IdempotentRoute,
    key: string,
    print: string,
  ): Promise<T> {
    const [row] = await this.db
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.userId, userId),
          eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.key, key),
        ),
      )
      .limit(1);

    // Swept between the insert and this read. Vanishingly rare, and refusing is
    // the safe answer: the client retries with the same key and claims it.
    if (!row) {
      throw new DomainError(ErrorCode.IDEMPOTENCY_CONFLICT, 'Retry this request.', [
        { field: 'idempotency-key', issue: 'in_progress' },
      ]);
    }

    if (row.fingerprint !== print) {
      throw new DomainError(
        ErrorCode.IDEMPOTENCY_CONFLICT,
        'This Idempotency-Key was already used for a different request.',
        [{ field: 'idempotency-key', issue: 'reused_with_different_body' }],
      );
    }

    if (row.statusCode === null || row.response === null) {
      throw new DomainError(
        ErrorCode.IDEMPOTENCY_CONFLICT,
        'A request with this Idempotency-Key is still being processed. Retry shortly.',
        [{ field: 'idempotency-key', issue: 'in_progress' }],
      );
    }

    const stored = row.response as Stored;
    if (stored.kind === 'domain')
      throw new DomainError(stored.code, stored.message, stored.details);
    if (stored.kind === 'http') throw new HttpException(stored.body, stored.status);

    const body = stored.body;
    return (
      body && typeof body === 'object' && !Array.isArray(body) ? { ...body, replayed: true } : body
    ) as T;
  }

  private async complete(userId: string, route: IdempotentRoute, key: string, stored: Stored) {
    await this.db
      .update(idempotencyKeys)
      .set({ statusCode: statusOf(stored), response: stored, completedAt: new Date() })
      .where(
        and(
          eq(idempotencyKeys.userId, userId),
          eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.key, key),
          sql`${idempotencyKeys.statusCode} IS NULL`,
        ),
      );
  }

  private async release(userId: string, route: IdempotentRoute, key: string) {
    await this.db
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.userId, userId),
          eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.key, key),
          sql`${idempotencyKeys.statusCode} IS NULL`,
        ),
      );
  }
}
