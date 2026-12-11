import { DomainError, ErrorCode } from '@finfusion/dto';

/** PKR has two decimal places (paisa); every amount this service takes is PKR (ADR-019 §2). */
export const PKR_SCALE = 2;

/**
 * A major-unit decimal string ("5000", "5000.5", "5000.50") to paisa, refusing
 * anything else — never via a float (ADR-006).
 */
export function toPaisa(value: unknown, field = 'amount'): bigint {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^\d{1,13}(\.\d{1,2})?$/.test(raw.trim())) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be an amount in rupees, like 5000 or 5000.50`, [
      { field, issue: 'malformed' },
    ]);
  }
  const [whole, frac = ''] = raw.trim().split('.');
  return BigInt(whole + frac.padEnd(PKR_SCALE, '0'));
}

/** Paisa to a major-unit string with exactly two decimals. */
export function toRupees(minor: bigint | string | number): string {
  const v = BigInt(minor);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const s = abs.toString().padStart(PKR_SCALE + 1, '0');
  return `${neg ? '-' : ''}${s.slice(0, -PKR_SCALE)}.${s.slice(-PKR_SCALE)}`;
}

/** `round_half_up(amount × bps / 10 000)` in integers (§3g "Amounts"). */
export function bpsOf(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps) + 5_000n) / 10_000n;
}
