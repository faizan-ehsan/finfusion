/**
 * Exact arithmetic on the merchant API's money strings ("12.50", "-3.00").
 *
 * The portal totals a day's in-store sales for the cashier to check against the
 * till. Adding `Number("0.10") + Number("0.20")` gives `0.30000000000000004`,
 * and a reconciliation screen that is wrong in the third decimal is worse than
 * none (ADR-006: integer minor units, zero floats). So the strings are read as
 * integers at the widest scale among them, added as `BigInt`, and written back
 * — string surgery, like `minor.ts`, with no float anywhere.
 *
 * Every figure the API returns for one currency already has that currency's
 * scale, so the widest scale *is* the currency's scale; `minScale` only decides
 * how an empty sum is written.
 */

const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;

function parse(v: string): { negative: boolean; whole: string; frac: string } | null {
  const m = DECIMAL.exec(v.trim());
  if (!m) return null;
  return { negative: m[1] === '-', whole: m[2], frac: m[3] ?? '' };
}

/** The exact sum of decimal strings. Blank and malformed values are skipped, not guessed at. */
export function sumDecimals(values: ReadonlyArray<string | null | undefined>, minScale = 2): string {
  const parsed = values.map((v) => (typeof v === 'string' ? parse(v) : null)).filter((p): p is NonNullable<typeof p> => p !== null);
  const scale = Math.max(minScale, ...parsed.map((p) => p.frac.length));
  let total = 0n;
  for (const p of parsed) {
    const minor = BigInt(p.whole + p.frac.padEnd(scale, '0'));
    total += p.negative ? -minor : minor;
  }
  return format(total, scale);
}

/** `a − b`, exactly. */
export function subtractDecimals(a: string, b: string): string {
  const pb = parse(b);
  if (!pb) return sumDecimals([a]);
  return sumDecimals([a, `${pb.negative ? '' : '-'}${pb.whole}${pb.frac ? `.${pb.frac}` : ''}`]);
}

function format(total: bigint, scale: number): string {
  const negative = total < 0n;
  const digits = (negative ? -total : total).toString().padStart(scale + 1, '0');
  const cut = digits.length - scale;
  const out = scale > 0 ? `${digits.slice(0, cut)}.${digits.slice(cut)}` : digits;
  return negative ? `-${out}` : out;
}
