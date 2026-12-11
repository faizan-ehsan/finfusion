/**
 * The invoice editor's live totals (screens #16 and #18), worked exactly as the
 * merchant service works them (`services/merchant/src/invoicing/money.ts`) so
 * the figure on screen is the figure on the PDF:
 *
 * - quantity in thousandths, tax rate in basis points, money in minor units —
 *   integers end to end, `BigInt`, no floats (ADR-006);
 * - per line, `subtotal = round_half_up(unit × quantity)` and
 *   `tax = round_half_up(subtotal × rate)`, each rounded once;
 * - the invoice is the sum of its lines.
 *
 * The server stays the authority — it re-prices every line on save and the
 * editor shows what came back. This is the preview a person types against.
 */

/**
 * Decimal places per currency. The money service's asset registry is the
 * source (`services/money/src/assets/registry.ts`); every fiat currency there
 * has two except these. A currency missing here would preview at two places
 * and the saved invoice would still be right.
 */
const SCALE: Record<string, number> = { JPY: 0, KRW: 0, KWD: 3 };
export function assetScale(asset: string): number {
  return SCALE[asset] ?? 2;
}

/** The fiat currencies the registry seeds — what an invoice or plan may be priced in. */
export const FIAT_CURRENCIES = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR', 'QAR', 'KWD', 'TRY', 'INR', 'BDT', 'CNY', 'JPY', 'KRW', 'CAD', 'AUD', 'CHF', 'SGD', 'MYR', 'EGP', 'ZAR', 'NGN'] as const;

const QUANTITY = /^(0|[1-9]\d{0,5})(\.\d{1,3})?$/;
const RATE = /^(0|[1-9]\d?|100)(\.\d{1,2})?$/;

export interface DraftLine {
  description: string;
  quantity: string;
  unitAmount: string;
  taxRate: string;
}

export type LineProblem = 'description' | 'quantity' | 'unitAmount' | 'taxRate' | 'roundsToZero';

function divRoundHalfUp(n: bigint, d: bigint): bigint {
  return (n * 2n + d) / (d * 2n);
}

/** Thousandths, or null when it is not a quantity the server would take. */
export function quantityMilli(raw: string): bigint | null {
  const s = raw.trim() === '' ? '1' : raw.trim();
  if (!QUANTITY.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const milli = BigInt(whole) * 1000n + BigInt(frac.padEnd(3, '0'));
  return milli > 0n && milli <= 100_000_000n ? milli : null;
}

/** Basis points; empty is no tax. Null when malformed or above 100%. */
export function rateBps(raw: string): number | null {
  const s = raw.trim();
  if (s === '') return 0;
  if (!RATE.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const bps = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return bps <= 10_000 ? bps : null;
}

/** Minor units at the scale, or null if it has more places than the currency or is not above zero. */
export function amountMinor(raw: string, scale: number): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > scale) return null;
  const minor = BigInt(m[1] + frac.padEnd(scale, '0'));
  return minor > 0n ? minor : null;
}

export function formatMinor(minor: bigint, scale: number): string {
  const digits = minor.toString().padStart(scale + 1, '0');
  if (scale === 0) return digits;
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

export interface PricedLine {
  problem: LineProblem | null;
  subtotal: bigint;
  tax: bigint;
}

export function priceLine(line: DraftLine, scale: number): PricedLine {
  const q = quantityMilli(line.quantity);
  const unit = amountMinor(line.unitAmount, scale);
  const rate = rateBps(line.taxRate);
  const description = line.description.trim();
  if (description.length < 1 || description.length > 200) return { problem: 'description', subtotal: 0n, tax: 0n };
  if (q === null) return { problem: 'quantity', subtotal: 0n, tax: 0n };
  if (unit === null) return { problem: 'unitAmount', subtotal: 0n, tax: 0n };
  if (rate === null) return { problem: 'taxRate', subtotal: 0n, tax: 0n };
  const subtotal = divRoundHalfUp(unit * q, 1000n);
  if (subtotal <= 0n) return { problem: 'roundsToZero', subtotal: 0n, tax: 0n };
  return { problem: null, subtotal, tax: divRoundHalfUp(subtotal * BigInt(rate), 10_000n) };
}

/** Every line priced, and the invoice's totals as display strings at the currency's scale. */
export function priceInvoice(lines: DraftLine[], asset: string) {
  const scale = assetScale(asset);
  const priced = lines.map((l) => priceLine(l, scale));
  const subtotal = priced.reduce((s, l) => s + l.subtotal, 0n);
  const tax = priced.reduce((s, l) => s + l.tax, 0n);
  return {
    scale,
    lines: priced.map((p) => ({ problem: p.problem, subtotal: formatMinor(p.subtotal, scale), tax: formatMinor(p.tax, scale) })),
    subtotal: formatMinor(subtotal, scale),
    tax: formatMinor(tax, scale),
    total: formatMinor(subtotal + tax, scale),
    valid: lines.length > 0 && lines.length <= 100 && priced.every((p) => p.problem === null),
  };
}
