import { and, asc, desc, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { DomainError, ErrorCode, decodeCursor, toPage, type Page } from '@finfusion/dto';
import { toMajor, toMinor } from '@finfusion/ledger-kit';
import type { KeyMode, LineItem } from '../db/schema.js';
import { recordMerchantEvent } from './events.js';

export { recordMerchantEvent };

/** Who is acting on a merchant's acquiring objects — a teammate in the portal, or a server key. */
export type AcquiringActor =
  | { kind: 'user'; id: string; stepUp?: boolean }
  | { kind: 'api_key'; id: string };

/** Largest single amount a checkout or charge may ask for: 1,000,000 in the asset's major unit. */
export const MAX_AMOUNT_MAJOR = '1000000';

const DECIMAL = /^(0|[1-9]\d{0,11})(\.\d{1,8})?$/;

/**
 * A major-unit amount from a request, as minor units — refused rather than
 * rounded when it carries more decimals than the asset has. "10.005 USD" is a
 * bug in the caller, and quietly charging 10.01 would be a second one.
 */
export function parseAmount(raw: unknown, scale: number, field = 'amount'): bigint {
  if (typeof raw !== 'string' || !DECIMAL.test(raw)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a decimal string such as "25.00"`, [
      { field, issue: 'malformed' },
    ]);
  }
  const [, frac = ''] = raw.split('.');
  if (frac.length > scale) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} has more decimal places than this currency (${scale})`, [
      { field, issue: 'too_precise' },
    ]);
  }
  return toMinor(raw, scale);
}

export function major(minor: bigint | string | null | undefined, scale: number): string | null {
  if (minor === null || minor === undefined) return null;
  return toMajor(BigInt(minor), scale);
}

/**
 * A redirect URL a merchant gave us. `https` always; plain `http` only to this
 * machine and only in test mode, where the demo shop and a developer's laptop
 * live. A live checkout that sent a paying customer to an unencrypted page
 * would hand the order confirmation to anyone on the café Wi-Fi.
 */
export function checkUrl(raw: unknown, field: string, mode: KeyMode): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 2_000) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a URL`, [{ field, issue: 'malformed' }]);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a URL`, [{ field, issue: 'malformed' }]);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && local && mode === 'test');
  if (!ok || url.username || url.password) {
    throw new DomainError(
      ErrorCode.VALIDATION_ERROR,
      `${field} must be https${mode === 'test' ? ' (or http://localhost in test mode)' : ''}, without credentials`,
      [{ field, issue: 'insecure_url' }],
    );
  }
  return url.toString();
}

/** Merchant metadata: at most 20 string pairs, short keys and values. */
export function checkMetadata(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'metadata must be an object of strings', [
      { field: 'metadata', issue: 'malformed' },
    ]);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 20) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'metadata may have at most 20 keys', [
      { field: 'metadata', issue: 'too_many_keys' },
    ]);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k) || typeof v !== 'string' || v.length > 500) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'metadata keys are 1–40 of [A-Za-z0-9_.-] and values strings of at most 500 characters',
        [{ field: `metadata.${k.slice(0, 40)}`, issue: 'malformed' }],
      );
    }
    out[k] = v;
  }
  return out;
}

/** Line items: name, whole quantity, unit price. Their total is checked against the amount by the caller. */
export function parseLineItems(raw: unknown, scale: number): LineItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 100) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'lineItems must be a list of at most 100 items', [
      { field: 'lineItems', issue: 'malformed' },
    ]);
  }
  return raw.map((item: unknown, i) => {
    const it = (item ?? {}) as Record<string, unknown>;
    const name = typeof it.name === 'string' ? it.name.trim() : '';
    const quantity = it.quantity ?? 1;
    if (name.length < 1 || name.length > 120) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `lineItems[${i}].name must be 1–120 characters`, [
        { field: `lineItems[${i}].name`, issue: 'malformed' },
      ]);
    }
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 1_000) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `lineItems[${i}].quantity must be a whole number from 1 to 1000`, [
        { field: `lineItems[${i}].quantity`, issue: 'malformed' },
      ]);
    }
    const unit = parseAmount(it.unitAmount, scale, `lineItems[${i}].unitAmount`);
    if (unit <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `lineItems[${i}].unitAmount must be positive`, [
        { field: `lineItems[${i}].unitAmount`, issue: 'not_positive' },
      ]);
    }
    return { name, quantity, unitAmountMinor: unit.toString() };
  });
}

export function lineItemsTotal(items: LineItem[]): bigint {
  return items.reduce((sum, i) => sum + BigInt(i.unitAmountMinor) * BigInt(i.quantity), 0n);
}

export function lineItemsView(items: LineItem[], scale: number) {
  return items.map((i) => ({
    name: i.name,
    quantity: i.quantity,
    unitAmount: toMajor(BigInt(i.unitAmountMinor), scale),
    amount: toMajor(BigInt(i.unitAmountMinor) * BigInt(i.quantity), scale),
  }));
}

/**
 * Keyset pagination over `(created_at, id)`, newest first.
 *
 * Compared at millisecond precision on both sides: Postgres keeps
 * microseconds, a cursor built from a JS `Date` keeps milliseconds, and
 * comparing the two raw skipped rows that shared a millisecond — the bug the
 * audit log's pagination hit in P6.1.
 */
export function keysetWhere(createdAt: AnyColumn, id: AnyColumn, cursor: string | undefined): SQL | undefined {
  const at = cursorAt(cursor);
  if (!at) return undefined;
  return sql`(date_trunc('milliseconds', ${createdAt}), ${id}) < (${at.at}::timestamptz, ${at.key}::uuid)`;
}

export function keysetOrder(createdAt: AnyColumn, id: AnyColumn): SQL[] {
  return [desc(sql`date_trunc('milliseconds', ${createdAt})`), desc(id)];
}

/**
 * The same keyset, oldest first — for a work queue, where what has waited
 * longest is what comes next (the dispute reviewers' queue, P6.8). Cursors are
 * built by `keysetPage` either way; only the direction differs.
 */
export function keysetWhereOldest(createdAt: AnyColumn, id: AnyColumn, cursor: string | undefined): SQL | undefined {
  const at = cursorAt(cursor);
  if (!at) return undefined;
  return sql`(date_trunc('milliseconds', ${createdAt}), ${id}) > (${at.at}::timestamptz, ${at.key}::uuid)`;
}

export function keysetOrderOldest(createdAt: AnyColumn, id: AnyColumn): SQL[] {
  return [asc(sql`date_trunc('milliseconds', ${createdAt})`), asc(id)];
}

function cursorAt(cursor: string | undefined): { at: string; key: string } | null {
  const decoded = decodeCursor(cursor);
  if (!decoded) return null;
  const sep = decoded.lastIndexOf('|');
  const at = decoded.slice(0, sep);
  const key = decoded.slice(sep + 1);
  if (sep < 1 || Number.isNaN(Date.parse(at)) || !isUuid(key)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', [{ field: 'cursor', issue: 'malformed' }]);
  }
  return { at, key };
}

export function keysetPage<T extends { createdAt: Date; id: string }>(rows: T[], limit: number): Page<T> {
  return toPage(rows, limit, (r) => `${r.createdAt.toISOString()}|${r.id}`);
}

export function where(...parts: Array<SQL | undefined>): SQL | undefined {
  return and(...parts.filter((p): p is SQL => p !== undefined));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

export function parseMode(raw: unknown): KeyMode {
  if (raw === undefined || raw === null || raw === '') return 'test';
  if (raw === 'test' || raw === 'live') return raw;
  throw new DomainError(ErrorCode.VALIDATION_ERROR, 'mode must be test or live', [{ field: 'mode', issue: 'malformed' }]);
}

/** Postgres unique-violation, which several inserts here treat as an answer rather than an error. */
export function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
}
