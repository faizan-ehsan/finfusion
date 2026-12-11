import { hundredthsToMinor, refundSplit, type PaymentBuckets } from '../acquiring/pricing.js';

/**
 * A dispute's money, as pure functions over bigint minor units (posting schemes
 * §3f S26–S28; ADR-014 §2–§5). No I/O, so every rule is a table test, and the
 * service only ever stores or posts amounts that already add up.
 */

/** ADR-014 §1: the fee a business pays for a dispute it lost — 15.00 in the payment's currency. */
export const DISPUTE_FEE_HUNDREDTHS = 1_500n;
/** Days (on the sandbox clock) the business has to answer before it loses by default. */
export const EVIDENCE_DAYS = 7;
/** How long after a payment its customer may still dispute it. */
export const DISPUTE_WINDOW_DAYS = 120;

export const CUSTOMER_REASONS = ['not_received', 'not_as_described', 'duplicate', 'unrecognised', 'canceled', 'other'] as const;
export type CustomerReason = (typeof CUSTOMER_REASONS)[number];

export function disputeFeeMinor(scale: number): bigint {
  return hundredthsToMinor(DISPUTE_FEE_HUNDREDTHS, scale);
}

/** How a freeze is drawn: the fee is not frozen (the platform holds it), the rest as a refund would be. */
export interface FreezeSplit {
  feeBackMinor: bigint;
  reserveMinor: bigint;
  pendingMinor: bigint;
  settledMinor: bigint;
  /** What `SETTLED` could not cover — never refused (ADR-014 §4). */
  unfrozenMinor: bigint;
}

/**
 * S26. The disputed amount less its proportional fee, drawn like a refund —
 * that payment's reserve in proportion, then its pending, then `SETTLED` — but
 * capped at what `SETTLED` holds, the rest recorded as unfrozen. `p.refundedMinor`
 * must already include what earlier lost disputes returned.
 */
export function freezeSplit(p: PaymentBuckets, amountMinor: bigint, settledAvailableMinor: bigint): FreezeSplit {
  const s = refundSplit(p, amountMinor);
  const available = settledAvailableMinor > 0n ? settledAvailableMinor : 0n;
  const settled = s.fromSettledMinor < available ? s.fromSettledMinor : available;
  return {
    feeBackMinor: s.feeBackMinor,
    reserveMinor: s.fromReserveMinor,
    pendingMinor: s.fromPendingMinor,
    settledMinor: settled,
    unfrozenMinor: s.fromSettledMinor - settled,
  };
}

export function frozenTotal(f: Pick<FreezeSplit, 'reserveMinor' | 'pendingMinor' | 'settledMinor'>): bigint {
  return f.reserveMinor + f.pendingMinor + f.settledMinor;
}

export interface ReleaseSplit {
  reserveMinor: bigint;
  pendingMinor: bigint;
  settledMinor: bigint;
}

/**
 * S27 — the business won (or the customer withdrew): the freeze returned
 * bucket by bucket, reserve to reserve and pending to pending, so neither is
 * paid out early for having been disputed. Except where that bucket has since
 * been emptied for good — the payment settled, or its reserve was released
 * while the dispute ran — when the money goes where it would have gone by now:
 * `SETTLED`.
 */
export function releaseSplit(
  f: Pick<FreezeSplit, 'reserveMinor' | 'pendingMinor' | 'settledMinor'>,
  payment: { settled: boolean; reserveReleased: boolean },
): ReleaseSplit {
  return {
    reserveMinor: payment.reserveReleased ? 0n : f.reserveMinor,
    pendingMinor: payment.settled ? 0n : f.pendingMinor,
    settledMinor: f.settledMinor + (payment.reserveReleased ? f.reserveMinor : 0n) + (payment.settled ? f.pendingMinor : 0n),
  };
}

export interface LossSplit {
  /** Back to the customer: the whole disputed amount. */
  repaidMinor: bigint;
  /** From the freeze. */
  frozenMinor: bigint;
  /** The proportional fee, from income — as a refund returns it. */
  feeBackMinor: bigint;
  /** What the freeze could not take: paid from platform losses, owed by the business. */
  shortfallMinor: bigint;
  /** The dispute fee: what `SETTLED` pays now, and what is owed. */
  feeMinor: bigint;
  feePaidMinor: bigint;
  feeOwedMinor: bigint;
}

/**
 * S28. The customer is repaid in full whatever the business holds; the fee is
 * taken from what is available and the rest becomes a debt the next
 * settlements repay (S23).
 */
export function lossSplit(
  amountMinor: bigint,
  f: FreezeSplit,
  disputeFee: bigint,
  settledAvailableMinor: bigint,
): LossSplit {
  const frozen = frozenTotal(f);
  if (frozen + f.feeBackMinor + f.unfrozenMinor !== amountMinor) {
    throw new Error('lossSplit: the freeze does not add up to the disputed amount');
  }
  const available = settledAvailableMinor > 0n ? settledAvailableMinor : 0n;
  const feePaid = disputeFee < available ? disputeFee : available;
  return {
    repaidMinor: amountMinor,
    frozenMinor: frozen,
    feeBackMinor: f.feeBackMinor,
    shortfallMinor: f.unfrozenMinor,
    feeMinor: disputeFee,
    feePaidMinor: feePaid,
    feeOwedMinor: disputeFee - feePaid,
  };
}

/** What of a payment can still be disputed: its amount less refunds and lost disputes. */
export function disputable(p: { amountMinor: bigint; refundedMinor: bigint; disputedMinor: bigint }): bigint {
  const left = p.amountMinor - p.refundedMinor - p.disputedMinor;
  return left > 0n ? left : 0n;
}
