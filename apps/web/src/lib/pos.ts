import { sumDecimals } from './decimal';
import type { Payment } from './merchant-api';

/**
 * The point of sale's logic (screens #13 and #14), kept out of the pages so the
 * test runner can reach it — a function inside a `.tsx` page cannot be imported
 * by vitest, and a Next.js page may not export anything but the page.
 *
 * ## The keypad
 *
 * The amount stays a valid money figure as it is typed: at most nine whole
 * digits and two decimals, one point, no leading zeros — so the "Charge"
 * button never has to explain why `00012..5` was refused.
 */
export function pressKey(current: string, key: string): string {
  if (key === 'back') return current.slice(0, -1);
  if (key === '.') return current.includes('.') ? current : `${current || '0'}.`;
  if (!/^\d$/.test(key)) return current;
  const [whole, frac] = current.split('.');
  if (frac !== undefined) return frac.length >= 2 ? current : current + key;
  if (whole === '0') return key;
  return whole.length >= 9 ? current : current + key;
}

/** Whatever was typed or pasted into the amount, cut down to what the keypad would have allowed. */
export function cleanAmount(raw: string): string {
  let out = '';
  for (const ch of raw.replace(/[^\d.]/g, '')) out = pressKey(out, ch);
  return out;
}

/** An amount the till may charge: a figure above zero. */
export function chargeable(amount: string): boolean {
  return /^\d{1,9}(\.\d{1,2})?$/.test(amount) && /[1-9]/.test(amount);
}

// --- The day close ----------------------------------------------------------------------------------

/** A date as the `YYYY-MM-DD` of the merchant's own calendar (the browser's). */
export function localYmd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * A local day as a half-open instant range `[start, end)`, and the UTC days it
 * overlaps — what to ask the API for, whose `from`/`to` are UTC days. Karachi's
 * 16 October runs 15 Oct 19:00 UTC to 16 Oct 19:00 UTC, so it asks for 15–16
 * and keeps only what falls inside the range. A 23- or 25-hour day (a DST
 * change) comes out right because the end is the next local midnight, not
 * start + 24 h.
 */
export function dayWindow(ymd: string): { start: number; end: number; from: string; to: string } {
  const start = new Date(`${ymd}T00:00:00`);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { start: start.getTime(), end: end.getTime(), from: utcDay(start.getTime()), to: utcDay(end.getTime() - 1) };
}

export interface CurrencyTotals {
  asset: string;
  sales: number;
  gross: string;
  fees: string;
  reserve: string;
  net: string;
  refunded: string;
}

/** What the till took, per currency: paid sales only, summed exactly. */
export function totalsByCurrency(rows: ReadonlyArray<Pick<Payment, 'status' | 'asset' | 'amount' | 'fee' | 'reserve' | 'net' | 'refunded'>>): CurrencyTotals[] {
  const by = new Map<string, Array<(typeof rows)[number]>>();
  for (const p of rows) {
    if (p.status !== 'succeeded') continue;
    const list = by.get(p.asset) ?? [];
    list.push(p);
    by.set(p.asset, list);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([asset, list]) => ({
      asset,
      sales: list.length,
      gross: sumDecimals(list.map((p) => p.amount)),
      fees: sumDecimals(list.map((p) => p.fee)),
      reserve: sumDecimals(list.map((p) => p.reserve)),
      net: sumDecimals(list.map((p) => p.net)),
      refunded: sumDecimals(list.map((p) => p.refunded)),
    }));
}

/** One CSV row per sale, for the day close's download. RFC 4180 quoting; formula-looking cells defused. */
export function salesCsv(rows: ReadonlyArray<Pick<Payment, 'createdAt' | 'id' | 'orderReference' | 'status' | 'method' | 'card' | 'asset' | 'amount' | 'fee' | 'reserve' | 'net' | 'refunded'>>): string {
  const head = ['time', 'payment_id', 'till_reference', 'status', 'method', 'card_last4', 'currency', 'amount', 'fee', 'reserve', 'net', 'refunded'];
  const esc = (raw: string) => {
    // A till reference is typed by a person; one starting `=`, `+`, `-` or `@`
    // would run as a formula when the file is opened in a spreadsheet.
    const v = /^[=+\-@\t\r]/.test(raw) && !/^-?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
    return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const lines = rows.map((p) =>
    [p.createdAt, p.id, p.orderReference ?? '', p.status, p.method, p.card?.last4 ?? '', p.asset, p.amount, p.fee, p.reserve, p.net, p.refunded].map(esc).join(','),
  );
  return `${[head.join(','), ...lines].join('\r\n')}\r\n`;
}
