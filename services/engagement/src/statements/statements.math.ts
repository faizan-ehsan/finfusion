import { DomainError, ErrorCode } from '@finfusion/dto';

/**
 * Dates and words for statements (P7.4), apart from the database so each can
 * be read and tested on its own. Statements use the real calendar — they are
 * documents about real dates — in Pakistan time (UTC+5, no daylight saving).
 */

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

/** `YYYY-MM` → that month in Pakistan time, `[from, to)`. */
export function monthBounds(month: unknown): { period: string; from: Date; to: Date } {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'month must be YYYY-MM', [{ field: 'month', issue: 'malformed' }]);
  }
  const [y, m] = month.split('-').map(Number) as [number, number];
  const from = new Date(Date.UTC(y, m - 1, 1) - PKT_OFFSET_MS);
  const to = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - PKT_OFFSET_MS);
  return { period: month, from, to };
}

/**
 * Pakistan's tax year runs from 1 July to 30 June: `2026` is the year
 * 1 July 2026 – 30 June 2027, written "FY2026-27".
 */
export function taxYearBounds(year: unknown): { period: string; from: Date; to: Date; label: string } {
  const y = typeof year === 'number' ? year : typeof year === 'string' && /^\d{4}$/.test(year) ? Number(year) : NaN;
  if (!Number.isInteger(y) || y < 2000 || y > 2100) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'year must be the year the tax year starts, like 2026', [{ field: 'year', issue: 'malformed' }]);
  }
  const from = new Date(Date.UTC(y, 6, 1) - PKT_OFFSET_MS);
  const to = new Date(Date.UTC(y + 1, 6, 1) - PKT_OFFSET_MS);
  const short = String((y + 1) % 100).padStart(2, '0');
  return { period: `FY${y}-${short}`, from, to, label: `1 July ${y} - 30 June ${y + 1}` };
}

/** The tax year `at` falls in, by its starting year. */
export function taxYearOf(at: Date): number {
  const local = new Date(at.getTime() + PKT_OFFSET_MS);
  return local.getUTCMonth() >= 6 ? local.getUTCFullYear() : local.getUTCFullYear() - 1;
}

/** The last `n` months, newest first, as `YYYY-MM` — the statement picker. */
export function recentMonths(now: Date, n = 12): string[] {
  const local = new Date(now.getTime() + PKT_OFFSET_MS);
  const out: string[] = [];
  let y = local.getUTCFullYear();
  let m = local.getUTCMonth() + 1;
  for (let i = 0; i < n; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

/** A Pakistan-time date and time for a statement line. */
export function pktDateTime(iso: string): string {
  const d = new Date(new Date(iso).getTime() + PKT_OFFSET_MS);
  const day = d.toISOString().slice(0, 10);
  return `${day} ${d.toISOString().slice(11, 16)}`;
}

export function pktDate(at: Date): string {
  return new Date(at.getTime() + PKT_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Minor units to a decimal string in the asset's own places, with thousands
 * separators — "12,500.00 PKR", "0.00500000 BTC". Never a float (ADR-006).
 */
export function formatMinor(minor: bigint | string, scale: number): string {
  const v = BigInt(minor);
  const neg = v < 0n;
  const abs = (neg ? -v : v).toString().padStart(scale + 1, '0');
  const whole = scale > 0 ? abs.slice(0, -scale) : abs;
  const frac = scale > 0 ? `.${abs.slice(-scale)}` : '';
  return `${neg ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac}`;
}

/** How a statement line names an entry, from the entry's type. Unknown types read as their own words. */
export function describeEntry(type: string, direction: 'DR' | 'CR'): string {
  const inOut = (incoming: string, outgoing: string) => (direction === 'CR' ? incoming : outgoing);
  if (type === 'demo_funding') return 'Welcome funds';
  if (type.startsWith('p2p') || type === 'payment' || type === 'link_paid' || type === 'link_paid_guest') return inOut('Payment received', 'Payment sent');
  if (type.startsWith('bill')) return 'Bill payment';
  if (type.startsWith('topup')) return 'Mobile top-up';
  if (type.startsWith('donation')) return 'Donation';
  if (type.startsWith('voucher')) return inOut('Voucher redeemed', 'Voucher bought');
  if (type.startsWith('fx_convert')) return 'Currency conversion';
  if (type === 'savings_deposit') return 'Moved to savings';
  if (type === 'savings_withdraw') return 'Back from savings';
  if (type === 'savings_accrual') return 'Savings profit';
  if (type.startsWith('remittance')) return inOut('Remittance received', 'Remittance sent');
  if (type.startsWith('bank_transfer')) return inOut('Bank transfer returned', 'Bank transfer');
  if (type.startsWith('card_')) return inOut('Card refund', 'Card payment');
  if (type.startsWith('merchant_payment')) return 'Payment to a business';
  if (type === 'merchant_refund') return 'Refund from a business';
  if (type === 'merchant_withdrawal') return 'Business withdrawal';
  if (type === 'agent_cash_in') return 'Cash-in at an agent';
  if (type === 'agent_cash_out') return 'Cash-out at an agent';
  if (type === 'agent_float_topup') return 'Agent float top-up';
  if (type === 'agent_settlement') return 'Agent settlement';
  if (type === 'reward_grant') return 'Reward';
  if (type === 'loyalty_points_redeemed') return 'Points redeemed';
  if (type === 'loan_disbursed') return 'Nano-loan received';
  if (type === 'loan_repaid' || type === 'loan_recovered') return 'Loan repayment';
  if (type.startsWith('payout')) return inOut('Payout received', 'Payout sent');
  if (type === 'fee') return 'Fee';
  if (type === 'hold') return 'Amount held';
  if (type === 'release') return 'Hold released';
  const words = type.replace(/_/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Movement';
}

/** The tax summary's buckets: what a person's records would ask for. */
export function taxBucket(type: string, direction: 'DR' | 'CR'): string {
  if (type === 'savings_accrual') return 'Profit on savings';
  if (type === 'reward_grant' || type === 'loyalty_points_redeemed') return 'Rewards and cashback';
  if (type === 'agent_settlement' || type === 'merchant_withdrawal') return 'Business income paid to you';
  if (type === 'demo_funding') return 'Welcome funds';
  if (type === 'fee') return 'Fees paid';
  if (type.startsWith('loan')) return direction === 'CR' ? 'Loans received' : 'Loan repayments';
  if (type.startsWith('savings_') || type === 'hold' || type === 'release') return 'Moves inside your wallet';
  return direction === 'CR' ? 'Other money in' : 'Other money out';
}
