import { DomainError, ErrorCode } from '@finfusion/dto';
import { toMajor } from '@finfusion/ledger-kit';
import { parseAmount } from '../acquiring/common.js';

/**
 * An invoice's arithmetic, in integers end to end.
 *
 * - **Quantity** is kept in thousandths (`1.5` hours → 1500), so a fractional
 *   quantity is exact. Three decimals is what invoicing tools offer and more
 *   than any real bill needs.
 * - **Tax rate** is kept in basis points (`17%` → 1700, `16.5%` → 1650), so a
 *   rate with a decimal is exact.
 * - **A line** is `subtotal = round_half_up(unit × quantity)` and
 *   `tax = round_half_up(subtotal × rate)`, each rounded **once**, per line.
 *   Rounding per line rather than on the invoice total is what a customer can
 *   check with a calculator against the PDF, line by line, and what tax
 *   authorities that ask for per-line tax expect.
 * - **The invoice** is the sum of its lines. Nothing is rounded twice.
 */

export const MAX_LINES = 100;
const MAX_QUANTITY_MILLI = 100_000_000n; // 100,000 units
const QUANTITY = /^(0|[1-9]\d{0,5})(\.\d{1,3})?$/;
const RATE = /^(0|[1-9]\d?|100)(\.\d{1,2})?$/;

/** Half-up division of a non-negative numerator. */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) throw new Error('divRoundHalfUp: non-negative numerator, positive denominator');
  return (numerator * 2n + denominator) / (denominator * 2n);
}

function bad(field: string, message: string, issue = 'malformed'): never {
  throw new DomainError(ErrorCode.VALIDATION_ERROR, message, [{ field, issue }]);
}

/** "2", "1.5", "0.25" → thousandths. A number is accepted too, for JSON clients. */
export function parseQuantity(raw: unknown, field: string): bigint {
  const s = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : raw;
  if (typeof s !== 'string' || !QUANTITY.test(s)) return bad(field, `${field} must be a number with at most 3 decimals, such as "2" or "1.5"`);
  const [whole, frac = ''] = s.split('.');
  const milli = BigInt(whole) * 1000n + BigInt(frac.padEnd(3, '0'));
  if (milli <= 0n) return bad(field, `${field} must be more than zero`, 'not_positive');
  if (milli > MAX_QUANTITY_MILLI) return bad(field, `${field} may be at most 100000`, 'too_large');
  return milli;
}

/** "17", "16.5", "0" → basis points. Empty means no tax. */
export function parseTaxRate(raw: unknown, field: string): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const s = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : raw;
  if (typeof s !== 'string' || !RATE.test(s)) return bad(field, `${field} must be a percentage from 0 to 100 with at most 2 decimals, such as "17" or "16.5"`);
  const [whole, frac = ''] = s.split('.');
  const bps = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (bps > 10_000) return bad(field, `${field} may be at most 100`, 'too_large');
  return bps;
}

export function formatQuantity(milli: bigint): string {
  const whole = milli / 1000n;
  const frac = (milli % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

export function formatTaxRate(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export interface LineInput {
  description?: unknown;
  quantity?: unknown;
  unitAmount?: unknown;
  taxRate?: unknown;
}

export interface Line {
  position: number;
  description: string;
  quantityMilli: bigint;
  unitAmountMinor: bigint;
  taxRateBps: number;
  subtotalMinor: bigint;
  taxMinor: bigint;
}

export function lineAmounts(unitAmountMinor: bigint, quantityMilli: bigint, taxRateBps: number) {
  const subtotalMinor = divRoundHalfUp(unitAmountMinor * quantityMilli, 1000n);
  const taxMinor = divRoundHalfUp(subtotalMinor * BigInt(taxRateBps), 10_000n);
  return { subtotalMinor, taxMinor };
}

/** Validates and prices every line. At least one, at most a hundred. */
export function parseLines(raw: unknown, scale: number): Line[] {
  if (!Array.isArray(raw) || raw.length === 0) return bad('items', 'An invoice needs at least one line', 'empty');
  if (raw.length > MAX_LINES) return bad('items', `An invoice may have at most ${MAX_LINES} lines`, 'too_many');
  return raw.map((item: unknown, i) => {
    const it = (item ?? {}) as LineInput;
    const description = typeof it.description === 'string' ? it.description.trim() : '';
    if (description.length < 1 || description.length > 200) bad(`items[${i}].description`, `items[${i}].description must be 1–200 characters`);
    const quantityMilli = parseQuantity(it.quantity ?? '1', `items[${i}].quantity`);
    const unitAmountMinor = parseAmount(it.unitAmount, scale, `items[${i}].unitAmount`);
    if (unitAmountMinor <= 0n) bad(`items[${i}].unitAmount`, `items[${i}].unitAmount must be more than zero`, 'not_positive');
    const taxRateBps = parseTaxRate(it.taxRate, `items[${i}].taxRate`);
    const { subtotalMinor, taxMinor } = lineAmounts(unitAmountMinor, quantityMilli, taxRateBps);
    if (subtotalMinor <= 0n) bad(`items[${i}]`, `items[${i}] comes to less than the smallest unit of the currency`, 'rounds_to_zero');
    return { position: i, description, quantityMilli, unitAmountMinor, taxRateBps, subtotalMinor, taxMinor };
  });
}

export function totals(lines: Array<Pick<Line, 'subtotalMinor' | 'taxMinor'>>) {
  const subtotalMinor = lines.reduce((s, l) => s + l.subtotalMinor, 0n);
  const taxMinor = lines.reduce((s, l) => s + l.taxMinor, 0n);
  return { subtotalMinor, taxMinor, totalMinor: subtotalMinor + taxMinor };
}

/** What is still owed — never negative; an overpayment is reported on its own. */
export function owed(totalMinor: bigint, paidMinor: bigint) {
  return {
    amountDueMinor: paidMinor >= totalMinor ? 0n : totalMinor - paidMinor,
    overpaidMinor: paidMinor > totalMinor ? paidMinor - totalMinor : 0n,
  };
}

export function major(minor: bigint | string, scale: number): string {
  return toMajor(BigInt(minor), scale);
}
