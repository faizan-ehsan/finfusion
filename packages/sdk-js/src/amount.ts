/**
 * Amounts as the customer types them, checked before a session is asked for —
 * so a button with a range answers "the smallest amount is 5.00" at once rather
 * than after a round trip. The server checks again and is the one that counts:
 * the amount that is charged is decided there, never here.
 */

const DECIMAL = /^\d{1,12}(\.\d{1,8})?$/;

/** A decimal string in major units ("10", "10.5", "10.50"), or null for anything else. */
export function parseDecimal(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().replace(/,/g, '');
  if (!DECIMAL.test(v)) return null;
  return v;
}

/** -1, 0 or 1, exactly — by digits, not by floating point. */
export function compareDecimal(a: string, b: string): number {
  const [aw, af = ''] = a.split('.');
  const [bw, bf = ''] = b.split('.');
  const scale = Math.max(af.length, bf.length);
  const x = BigInt(`${aw}${af.padEnd(scale, '0')}`);
  const y = BigInt(`${bw}${bf.padEnd(scale, '0')}`);
  return x < y ? -1 : x > y ? 1 : 0;
}

export type AmountProblem = 'invalid' | 'below_min' | 'above_max';

/** Why `raw` cannot be paid on a button with this range — or null when it can. */
export function amountProblem(raw: unknown, min: string | null, max: string | null): AmountProblem | null {
  const v = parseDecimal(raw);
  if (v === null || compareDecimal(v, '0') <= 0) return 'invalid';
  if (min !== null && compareDecimal(v, min) < 0) return 'below_min';
  if (max !== null && compareDecimal(v, max) > 0) return 'above_max';
  return null;
}
