import { describe, expect, it } from 'vitest';
import type { PaymentBuckets } from '../../acquiring/pricing.js';
import { disputable, disputeFeeMinor, freezeSplit, frozenTotal, lossSplit, releaseSplit } from '../math.js';

// §3f's 100.00 wallet payment: 1.50 fee, 10.00 reserve, 88.50 net.
const fresh: PaymentBuckets = {
  amountMinor: 100_00n,
  feeMinor: 1_50n,
  reserveMinor: 10_00n,
  feeRemainingMinor: 1_50n,
  reserveRemainingMinor: 10_00n,
  pendingRemainingMinor: 88_50n,
  refundedMinor: 0n,
};
// Three days later: T+2 has moved the 88.50 to SETTLED.
const settled: PaymentBuckets = { ...fresh, pendingRemainingMinor: 0n };

describe('the freeze (S26)', () => {
  it('reproduces §3f: 100.00 disputed three days later freezes 10.00 of reserve and 88.50 of SETTLED, not the 1.50 fee', () => {
    const f = freezeSplit(settled, 100_00n, 500_00n);
    expect(f).toEqual({ feeBackMinor: 1_50n, reserveMinor: 10_00n, pendingMinor: 0n, settledMinor: 88_50n, unfrozenMinor: 0n });
    expect(frozenTotal(f)).toBe(98_50n);
  });

  it('freezes pending before SETTLED while the payment has not settled', () => {
    expect(freezeSplit(fresh, 100_00n, 0n)).toEqual({ feeBackMinor: 1_50n, reserveMinor: 10_00n, pendingMinor: 88_50n, settledMinor: 0n, unfrozenMinor: 0n });
    // A partial dispute draws in proportion, like S25's 40.00 refund.
    expect(freezeSplit(fresh, 40_00n, 0n)).toEqual({ feeBackMinor: 60n, reserveMinor: 4_00n, pendingMinor: 35_40n, settledMinor: 0n, unfrozenMinor: 0n });
  });

  it('never refuses: what SETTLED cannot cover is recorded as unfrozen', () => {
    expect(freezeSplit(settled, 100_00n, 20_00n)).toMatchObject({ settledMinor: 20_00n, unfrozenMinor: 68_50n });
    expect(freezeSplit(settled, 100_00n, -5_00n)).toMatchObject({ settledMinor: 0n, unfrozenMinor: 88_50n });
  });

  it('respects what refunds already took', () => {
    const afterRefund = { ...fresh, feeRemainingMinor: 90n, reserveRemainingMinor: 6_00n, pendingRemainingMinor: 53_10n, refundedMinor: 40_00n };
    // The remaining 60.00: the rest of the fee, of the reserve and of the pending.
    expect(freezeSplit(afterRefund, 60_00n, 0n)).toEqual({ feeBackMinor: 90n, reserveMinor: 6_00n, pendingMinor: 53_10n, settledMinor: 0n, unfrozenMinor: 0n });
    expect(() => freezeSplit(afterRefund, 60_01n, 0n)).toThrow();
  });
});

describe('the release (S27)', () => {
  const f = { reserveMinor: 10_00n, pendingMinor: 30_00n, settledMinor: 58_50n };

  it('returns each part to its own bucket while the payment has not moved on', () => {
    expect(releaseSplit(f, { settled: false, reserveReleased: false })).toEqual(f);
  });

  it('sends a part whose bucket has been emptied for good to SETTLED instead', () => {
    expect(releaseSplit(f, { settled: true, reserveReleased: false })).toEqual({ reserveMinor: 10_00n, pendingMinor: 0n, settledMinor: 88_50n });
    expect(releaseSplit(f, { settled: true, reserveReleased: true })).toEqual({ reserveMinor: 0n, pendingMinor: 0n, settledMinor: 98_50n });
  });
});

describe('the loss (S28)', () => {
  it('reproduces §3f: the customer repaid 100.00 from 98.50 frozen and the 1.50 fee, and a 15.00 fee charged', () => {
    const f = freezeSplit(settled, 100_00n, 500_00n);
    expect(lossSplit(100_00n, f, disputeFeeMinor(2), 200_00n)).toEqual({
      repaidMinor: 100_00n,
      frozenMinor: 98_50n,
      feeBackMinor: 1_50n,
      shortfallMinor: 0n,
      feeMinor: 15_00n,
      feePaidMinor: 15_00n,
      feeOwedMinor: 0n,
    });
  });

  it('repays the customer in full when the business could not cover it, and records what it owes', () => {
    const f = freezeSplit(settled, 100_00n, 20_00n);
    expect(lossSplit(100_00n, f, 15_00n, 4_00n)).toMatchObject({ repaidMinor: 100_00n, frozenMinor: 30_00n, shortfallMinor: 68_50n, feePaidMinor: 4_00n, feeOwedMinor: 11_00n });
    expect(lossSplit(100_00n, f, 15_00n, 0n)).toMatchObject({ feePaidMinor: 0n, feeOwedMinor: 15_00n });
  });

  it('refuses a freeze that does not add up', () => {
    const f = freezeSplit(settled, 100_00n, 500_00n);
    expect(() => lossSplit(99_00n, f, 15_00n, 0n)).toThrow();
  });

  it('charges 15.00 in the payment’s own minor units', () => {
    expect([disputeFeeMinor(2), disputeFeeMinor(0), disputeFeeMinor(3)]).toEqual([15_00n, 15n, 15_000n]);
  });
});

describe('what can be disputed', () => {
  it('is what refunds and lost disputes have not returned', () => {
    expect(disputable({ amountMinor: 100_00n, refundedMinor: 40_00n, disputedMinor: 0n })).toBe(60_00n);
    expect(disputable({ amountMinor: 100_00n, refundedMinor: 40_00n, disputedMinor: 60_00n })).toBe(0n);
    expect(disputable({ amountMinor: 100_00n, refundedMinor: 100_00n, disputedMinor: 0n })).toBe(0n);
  });
});
