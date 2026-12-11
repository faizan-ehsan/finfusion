import { and, asc, desc, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { DomainError, ErrorCode, decodeCursor, toPage, type Page } from '@finfusion/dto';

/**
 * Keyset pagination over `(created_at, id)` — the merchant service's helpers
 * (`acquiring/common.ts` there tells the millisecond story), so every list in
 * this service answers doc 12's `{ data, meta: { nextCursor, hasMore } }`.
 */
export function keysetWhere(createdAt: AnyColumn, id: AnyColumn, cursor: string | undefined): SQL | undefined {
  const at = cursorAt(cursor);
  if (!at) return undefined;
  return sql`(date_trunc('milliseconds', ${createdAt}), ${id}) < (${at.at}::timestamptz, ${at.key}::uuid)`;
}

export function keysetOrder(createdAt: AnyColumn, id: AnyColumn): SQL[] {
  return [desc(sql`date_trunc('milliseconds', ${createdAt})`), desc(id)];
}

/** Oldest first — for a work queue, where what has waited longest comes next. */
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

/** Postgres unique-violation, which some inserts treat as an answer rather than an error. */
export function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
}

/** The signed-in user's id, or a 401-shaped refusal. */
export function uid(user: { sub?: string; id?: string } | undefined): string {
  const id = user?.sub ?? user?.id;
  if (!id) throw new DomainError(ErrorCode.UNAUTHENTICATED, 'Sign in first');
  return id;
}

/** A trimmed string of at most `max` characters, or a 400 naming the field. */
export function text(raw: unknown, field: string, max: number, opts: { min?: number; optional?: boolean } = {}): string | null {
  if (raw === undefined || raw === null || raw === '') {
    if (opts.optional) return null;
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} is required`, [{ field, issue: 'required' }]);
  }
  if (typeof raw !== 'string') throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be text`, [{ field, issue: 'malformed' }]);
  const v = raw.trim();
  if (v.length < (opts.min ?? 1) || v.length > max) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be ${opts.min ?? 1}–${max} characters`, [{ field, issue: 'length' }]);
  }
  return v;
}

/** Uploaded files this service accepts: PDF, PNG or JPEG, sniffed, not trusted. */
export const FILE_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

export interface UploadedFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/** The bytes agree with the type the browser claimed — a PDF starts like a PDF. */
export function sniffMatches(type: string, b: Buffer): boolean {
  if (type === 'application/pdf') return b.subarray(0, 5).toString('latin1') === '%PDF-';
  if (type === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return false;
}

/** A file name safe to put in a `Content-Disposition` header. */
export function safeName(raw: string, ext: string, fallback = 'document'): string {
  const base = (raw || fallback)
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9 _.-]+/g, '_')
    .trim()
    .slice(0, 80);
  return `${base || fallback}.${ext}`;
}
