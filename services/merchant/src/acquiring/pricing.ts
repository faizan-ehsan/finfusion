import type { PaymentMethod } from '../db/schema.js';

/**
 * What a payment costs the merchant, and how a refund is drawn back — the
 * arithmetic ADR-014 decides and `docs/posting-schemes.md` §3f works through to
 * the cent. Pure functions over bigint minor units: no I/O, so every rule is a
 * table test and the ledger templates only ever see amounts that add up.
 */

/** ADR-014 §1: by method. Basis points on the gross, plus a fixed part in major units. */
export const PRICING: Record<PaymentMethod, { bps: bigint; fixedHundredths: bigint }> = {
  wallet: { bps: 150n, fixedHundredths: 0n },
  card: { bps: 290n, fixedHundredths: 30n },
};

/** 10% of gross, held 90 (sandbox) days. */
export const RESERVE_BPS = 1_000n;

/** 0.50 in any currency — keeps `net ≥ 0` under the card fee's fixed part (§3f). */
export const MIN_CHARGE_HUNDREDTHS = 50n;

/** `round_half_up(n / d)` for non-negative n and positive d. */
export function divRoundHalfUp(n: bigint, d: bigint): bigint {
  if (n < 0n || d <= 0n) throw new Error('divRoundHalfUp: non-negative numerator, positive divisor');
  return (n * 2n + d) / (d * 2n);
}

/** A number of hundredths of a major unit, in `scale`-digit minor units, rounded half up. */
export function hundredthsToMinor(hundredths: bigint, scale: number): bigint {
  return divRoundHalfUp(hundredths * 10n ** BigInt(scale), 100n);
}

/** The smallest amount a checkout may ask for, in the asset's minor units. */
export function minimumCharge(scale: number): bigint {
  return hundredthsToMinor(MIN_CHARGE_HUNDREDTHS, scale);
}

export interface Price {
  feeMinor: bigint;
  reserveMinor: bigint;
  netMinor: bigint;
}

/**
 * `fee = round_half_up(gross × bps / 10 000) + fixed`, `reserve =
 * round_half_up(gross × 10%)`, `net = gross − fee − reserve`.
 *
 * Refuses an amount below the minimum rather than returning a negative net:
 * the minimum is enforced where a session is created, and reaching here with
 * less is a bug worth an exception, not a price.
 */
export function price(method: PaymentMethod, grossMinor: bigint, scale: number): Price {
  if (grossMinor < minimumCharge(scale)) {
    throw new Error(`price: ${grossMinor} is below the minimum charge`);
  }
  const p = PRICING[method];
  const feeMinor = divRoundHalfUp(grossMinor * p.bps, 10_000n) + hundredthsToMinor(p.fixedHundredths, scale);
  const reserveMinor = divRoundHalfUp(grossMinor * RESERVE_BPS, 10_000n);
  const netMinor = grossMinor - feeMinor - reserveMinor;
  if (netMinor < 0n) throw new Error('price: fee and reserve exceed the gross');
  return { feeMinor, reserveMinor, netMinor };
}

/** What a payment has left to draw on, and what has already been refunded. */
export interface PaymentBuckets {
  amountMinor: bigint;
  feeMinor: bigint;
  reserveMinor: bigint;
  feeRemainingMinor: bigint;
  reserveRemainingMinor: bigint;
  pendingRemainingMinor: bigint;
  refundedMinor: bigint;
}

export interface RefundSplit {
  feeBackMinor: bigint;
  fromReserveMinor: bigint;
  fromPendingMinor: bigint;
  fromSettledMinor: bigint;
}

/**
 * How a refund of `refundMinor` is drawn (ADR-014 §2, posting-schemes S25):
 *
 * 1. **The fee, in proportion** — `round_half_up(fee × refund / amount)`, and on
 *    the refund that completes the payment, whatever of the fee is left, so a
 *    full refund returns the whole fee however it was split.
 * 2. **The reserve, in proportion**, capped at what that payment still has
 *    reserved; on the final refund, all of what is left.
 * 3. **That payment's remaining pending**, then
 * 4. **the merchant's SETTLED balance** for the rest.
 *
 * Every part is capped by what is left, so a refund can never draw a bucket
 * below zero — and the parts always sum to the refund.
 */
export function refundSplit(p: PaymentBuckets, refundMinor: bigint): RefundSplit {
  if (refundMinor <= 0n) throw new Error('refundSplit: refund must be positive');
  const refundable = p.amountMinor - p.refundedMinor;
  if (refundMinor > refundable) throw new Error('refundSplit: refund exceeds what is left of the payment');
  const final = refundMinor === refundable;

  const feeShare = final ? p.feeRemainingMinor : divRoundHalfUp(p.feeMinor * refundMinor, p.amountMinor);
  const feeBackMinor = min(feeShare, p.feeRemainingMinor, refundMinor);
  let need = refundMinor - feeBackMinor;

  const reserveShare = final ? p.reserveRemainingMinor : divRoundHalfUp(p.reserveMinor * refundMinor, p.amountMinor);
  const fromReserveMinor = min(reserveShare, p.reserveRemainingMinor, need);
  need -= fromReserveMinor;

  const fromPendingMinor = min(p.pendingRemainingMinor, need);
  need -= fromPendingMinor;

  return { feeBackMinor, fromReserveMinor, fromPendingMinor, fromSettledMinor: need };
}

function min(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}
