import { DomainError, ErrorCode } from './errors.js';

/**
 * Cursor pagination per api-standards §4.
 *
 * `{ data, meta: { nextCursor, hasMore } }` with `?limit=&cursor=`, default 20,
 * max 100.
 *
 * Cursors are **opaque by contract**: clients must treat them as blobs and only
 * ever echo them back. Encoding them rather than exposing a raw timestamp is
 * what lets the underlying ordering change later without breaking a client that
 * stored one — and the query stays scoped by user id server-side, so a
 * hand-crafted cursor still cannot reach another user's rows.
 *
 * Offset pagination is deliberately not offered: against an append-only ledger,
 * `OFFSET n` silently skips or repeats rows as new entries land mid-scroll.
 *
 * ---
 *
 * This module previously held a second, weaker implementation (`normalizeLimit`,
 * which silently clamped a nonsensical limit instead of rejecting it) while the
 * money service carried the strict one. Nothing called the weak version, so the
 * divergence never surfaced — but "what does `limit` mean" having two answers in
 * one repo is how an API stops being uniform. The strict behaviour wins because
 * silently reinterpreting a client's request hides their bug from them.
 *
 * Framework-free on purpose: it raises `DomainError`, which the platform filter
 * renders as the documented 400 envelope with a stable code. That is strictly
 * better than the generic Nest 400 it replaces.
 */
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export interface PageQuery {
  limit?: number;
  cursor?: string;
}

export interface PageMeta {
  nextCursor: string | null;
  hasMore: boolean;
}

export interface Page<T> {
  data: T[];
  meta: PageMeta;
}

/** Clamps a client-supplied `?limit=` into the documented range. */
export function parseLimit(raw?: string | number): number {
  if (raw === undefined || raw === '') return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'limit must be a positive integer', [
      { field: 'limit', issue: 'must_be_positive_integer' },
    ]);
  }
  return Math.min(n, MAX_LIMIT);
}

export function encodeCursor(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

export function decodeCursor(raw?: string): string | null {
  if (!raw) return null;
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    if (!decoded) throw new Error('empty');
    return decoded;
  } catch {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', [
      { field: 'cursor', issue: 'malformed' },
    ]);
  }
}

/**
 * Turns `limit + 1` fetched rows into a page.
 *
 * Over-fetching by one is how `hasMore` is answered without a second COUNT
 * query — if the extra row came back, there is more.
 */
export function toPage<T>(rows: T[], limit: number, cursorOf: (row: T) => string): Page<T> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const last = data[data.length - 1];
  return {
    data,
    meta: {
      nextCursor: hasMore && last ? encodeCursor(cursorOf(last)) : null,
      hasMore,
    },
  };
}

/**
 * Wraps a **complete** collection in the standard envelope.
 *
 * `hasMore: false` here is a statement of fact — every row is present — not a
 * default. Do not reach for this on a route that takes a client `?limit=`: the
 * list may have been truncated, and reporting it as complete makes a client
 * stop and present a partial list as the whole thing. Use `limitedList` there.
 */
export function wholeList<T>(rows: T[]): Page<T> {
  return { data: rows, meta: { nextCursor: null, hasMore: false } };
}

/**
 * Wraps a list that was **capped by a `?limit=`** but has no cursor.
 *
 * The middle case, and the one that is easy to get wrong in both directions.
 * `wholeList` would claim `hasMore: false` on a list that was truncated — a
 * client believes it has everything and silently shows a partial answer.
 * `toPage` would hand back a `nextCursor` that the route cannot accept, so a
 * client that used it would get a 400 for following instructions.
 *
 * So: `hasMore` is answered honestly by over-fetching one row, and `nextCursor`
 * is `null` because there genuinely is no cursor to give. A client that sees
 * `hasMore: true` with no cursor raises its `limit` — which is exactly what
 * these routes support.
 *
 * Callers must pass the rows they got from a `limit + 1` query. Passing exactly
 * `limit` rows makes this report `hasMore: false`, which is the same lie in a
 * different place — so the over-fetch belongs in the query, not here.
 *
 * A route that later gains real cursor support should move to `toPage`.
 */
export function limitedList<T>(rows: T[], limit: number): Page<T> {
  const hasMore = rows.length > limit;
  return {
    data: hasMore ? rows.slice(0, limit) : rows,
    meta: { nextCursor: null, hasMore },
  };
}
