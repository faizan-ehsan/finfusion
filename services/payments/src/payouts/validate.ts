import { toMinor } from '@finfusion/ledger-kit';
import { isValidIban, normalizeIban } from '../bankrail/iban.js';
import { MAX_PAYOUT_ROWS } from './payouts.dto.js';
import { parseCsv, type ParsedCsv } from './csv.js';

/**
 * Turning an uploaded file into rows that can be paid — or refused with a reason
 * the uploader can act on.
 *
 * Pure: no database, no clock, no network. Everything here is a decision about
 * the *file*, which means it can be tested exhaustively without a stack running
 * and it cannot behave differently on the day it matters.
 *
 * Resolution — does `@ayesha` exist? — is deliberately **not** here. It needs
 * the profile service, it is the slow part of validating 10,000 rows, and mixing
 * it in would make this untestable in isolation. The service does that pass
 * afterwards, against the rows this one accepted.
 */

export type PayoutDestination = 'wallet' | 'bank';

export interface CandidateRow {
  rowNumber: number;
  destination: PayoutDestination;
  /** Exactly as uploaded — the reconciliation report shows the user their own text. */
  recipientRef: string;
  /** Normalised for matching: an IBAN without spaces, a handle lowercased. */
  lookupKey: string;
  amountMinor: bigint;
  name: string | null;
  reference: string | null;
}

export interface RejectedRow {
  rowNumber: number;
  /** The offending value, echoed so the uploader can find it. */
  value: string;
  field: string;
  error: string;
}

export interface ValidationResult {
  accepted: CandidateRow[];
  rejected: RejectedRow[];
  totalMinor: bigint;
}

/** Default header names, overridable per upload (screen 46's column mapping). */
export const DEFAULT_COLUMNS = {
  recipient: 'recipient',
  amount: 'amount',
  name: 'name',
  reference: 'reference',
} as const;

export class PayoutFileError extends Error {}

/**
 * A recipient string is a handle or an IBAN, and which one is derived.
 *
 * IBAN first: a valid IBAN cannot be a FinFusion handle (handles start `@` or
 * are an email or a phone number), so there is no string both branches claim.
 */
export function classifyRecipient(raw: string): { destination: PayoutDestination; lookupKey: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const asIban = normalizeIban(trimmed);
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{6,30}$/.test(asIban) && isValidIban(asIban)) {
    return { destination: 'bank', lookupKey: asIban };
  }

  // Anything else is treated as a wallet handle and resolved later. Refusing
  // here on shape would mean maintaining a second copy of the profile service's
  // idea of what a handle looks like, which is how the two drift apart.
  return { destination: 'wallet', lookupKey: trimmed.toLowerCase() };
}

/** Maps a parsed file onto column indices, honouring a caller's overrides. */
function columnIndices(
  header: string[],
  mapping: Record<string, string> | undefined,
): Record<keyof typeof DEFAULT_COLUMNS, number> {
  const pick = (field: keyof typeof DEFAULT_COLUMNS): number => {
    const wanted = (mapping?.[field] ?? DEFAULT_COLUMNS[field]).trim().toLowerCase();
    return header.indexOf(wanted);
  };

  const idx = {
    recipient: pick('recipient'),
    amount: pick('amount'),
    name: pick('name'),
    reference: pick('reference'),
  };

  // The two required columns are named in the error, because "invalid file" is
  // useless to somebody looking at a spreadsheet with thirty columns.
  const missing: string[] = [];
  if (idx.recipient < 0) missing.push(mapping?.recipient ?? DEFAULT_COLUMNS.recipient);
  if (idx.amount < 0) missing.push(mapping?.amount ?? DEFAULT_COLUMNS.amount);
  if (missing.length) {
    throw new PayoutFileError(
      `The file has no ${missing.map((m) => `"${m}"`).join(' or ')} column. ` +
        `Found: ${header.map((h) => `"${h}"`).join(', ')}.`,
    );
  }
  return idx;
}

/**
 * Validates rows already in memory (the JSON API path).
 *
 * `scale` is the asset's decimal places. Passed in rather than looked up so this
 * stays pure.
 */
export function validateRows(
  rows: ReadonlyArray<{
    rowNumber: number;
    recipient: string;
    amount: string;
    name?: string | undefined;
    reference?: string | undefined;
  }>,
  scale: number,
): ValidationResult {
  if (rows.length > MAX_PAYOUT_ROWS) {
    throw new PayoutFileError(
      `A batch takes at most ${MAX_PAYOUT_ROWS.toLocaleString('en-US')} rows; this one has ` +
        `${rows.length.toLocaleString('en-US')}. Split it and upload the parts.`,
    );
  }

  const accepted: CandidateRow[] = [];
  const rejected: RejectedRow[] = [];
  let totalMinor = 0n;

  /** lookupKey -> the first row that claimed it. */
  const seen = new Map<string, number>();

  for (const row of rows) {
    const classified = classifyRecipient(row.recipient ?? '');
    if (!classified) {
      rejected.push({
        rowNumber: row.rowNumber,
        field: 'recipient',
        value: row.recipient ?? '',
        error: 'No recipient.',
      });
      continue;
    }

    /*
     * A destination that appears twice is refused, and the message names the
     * other row.
     *
     * This is a judgement call and the asymmetry is the reason: paying somebody
     * twice is expensive, slow to unwind, and usually discovered by them rather
     * than by us, while refusing a legitimate double payment costs the uploader
     * one edit and a re-upload. A duplicated line in a payroll file is far more
     * often a paste than an intention.
     */
    const firstSeen = seen.get(classified.lookupKey);
    if (firstSeen !== undefined) {
      rejected.push({
        rowNumber: row.rowNumber,
        field: 'recipient',
        value: row.recipient,
        error: `Same destination as row ${firstSeen}. Combine them into one row if this is deliberate.`,
      });
      continue;
    }

    const raw = (row.amount ?? '').trim();
    if (!/^\d+(\.\d+)?$/.test(raw)) {
      rejected.push({
        rowNumber: row.rowNumber,
        field: 'amount',
        value: row.amount ?? '',
        error: 'Not an amount. Use digits and at most one decimal point, with no currency symbol.',
      });
      continue;
    }

    let amountMinor: bigint;
    try {
      amountMinor = toMinor(raw, scale);
    } catch {
      rejected.push({
        rowNumber: row.rowNumber,
        field: 'amount',
        value: row.amount,
        error: `Too many decimal places for this currency (at most ${scale}).`,
      });
      continue;
    }

    if (amountMinor <= 0n) {
      rejected.push({
        rowNumber: row.rowNumber,
        field: 'amount',
        value: row.amount,
        error: 'Amount must be more than zero.',
      });
      continue;
    }

    seen.set(classified.lookupKey, row.rowNumber);
    totalMinor += amountMinor;
    accepted.push({
      rowNumber: row.rowNumber,
      destination: classified.destination,
      recipientRef: row.recipient.trim(),
      lookupKey: classified.lookupKey,
      amountMinor,
      name: row.name?.trim() || null,
      reference: row.reference?.trim() || null,
    });
  }

  return { accepted, rejected, totalMinor };
}

/** Parses and validates an uploaded CSV in one step. */
export function validateCsv(
  text: string,
  scale: number,
  mapping?: Record<string, string>,
): ValidationResult & { header: string[] } {
  let parsed: ParsedCsv;
  try {
    parsed = parseCsv(text);
  } catch (e) {
    throw new PayoutFileError((e as Error).message);
  }

  const idx = columnIndices(parsed.header, mapping);
  const cell = (cells: string[], at: number): string | undefined =>
    at >= 0 ? cells[at] : undefined;

  const result = validateRows(
    parsed.rows.map((r) => ({
      rowNumber: r.rowNumber,
      recipient: cell(r.cells, idx.recipient) ?? '',
      amount: cell(r.cells, idx.amount) ?? '',
      name: cell(r.cells, idx.name),
      reference: cell(r.cells, idx.reference),
    })),
    scale,
  );

  return { ...result, header: parsed.header };
}
