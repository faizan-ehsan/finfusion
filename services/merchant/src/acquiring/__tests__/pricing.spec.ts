import { describe, expect, it } from 'vitest';
import {
  divRoundHalfUp,
  hundredthsToMinor,
  minimumCharge,
  price,
  refundSplit,
  type PaymentBuckets,
} from '../pricing.js';

/**
 * ADR-014's arithmetic, against the worked numbers in
 * `docs/posting-schemes.md` §3f — the same figures the ledger templates' specs
 * reproduce, so the service and the scheme cannot disagree by a cent.
 */

describe('rounding', () => {
  it.each([
    [0n, 3n, 0n],
    [1n, 2n, 1n], // 0.5 rounds up
    [3n, 2n, 2n], // 1.5 rounds up
    [5n, 4n, 1n], // 1.25 rounds down
    [7n, 4n, 2n], // 1.75 rounds up
    [150n * 4_000n, 10_000n, 60n],
  ])('%s / %s rounds half up to %s', (n, d, out) => {
    expect(divRoundHalfUp(n, d)).toBe(out);
  });

  it('refuses a negative numerator or a zero divisor rather than rounding them', () => {
    expect(() => divRoundHalfUp(-1n, 2n)).toThrow();
    expect(() => divRoundHalfUp(1n, 0n)).toThrow();
  });

  it('scales fixed amounts to the asset', () => {
    expect(hundredthsToMinor(30n, 2)).toBe(30n); // USD 0.30
    expect(hundredthsToMinor(30n, 3)).toBe(300n); // KWD 0.300
    expect(hundredthsToMinor(30n, 0)).toBe(0n); // JPY: 0.3 of a yen rounds away
    expect(minimumCharge(2)).toBe(50n);
    expect(minimumCharge(0)).toBe(1n); // half a yen rounds up to one
  });
});

describe('price — the worked 100.00 USD payment (§3f)', () => {
  it('wallet: 1.50 fee, 10.00 reserve, 88.50 to pending', () => {
    expect(price('wallet', 10_000n, 2)).toEqual({ feeMinor: 150n, reserveMinor: 1_000n, netMinor: 8_850n });
  });

  it('card: 2.90 + 0.30 fee, 10.00 reserve, 86.80 to pending', () => {
    expect(price('card', 10_000n, 2)).toEqual({ feeMinor: 320n, reserveMinor: 1_000n, netMinor: 8_680n });
  });

  it('keeps net non-negative at the minimum charge — the reason the minimum is 0.50', () => {
    const p = price('card', 50n, 2);
    expect(p).toEqual({ feeMinor: 31n, reserveMinor: 5n, netMinor: 14n });
    expect(p.feeMinor + p.reserveMinor + p.netMinor).toBe(50n);
  });

  it('always adds up, across amounts and scales', () => {
    for (const scale of [0, 2, 3]) {
      for (const gross of [minimumCharge(scale), 99n, 101n, 12_345n, 999_999_999n]) {
        if (gross < minimumCharge(scale)) continue;
        for (const method of ['wallet', 'card'] as const) {
          const p = price(method, gross, scale);
          expect(p.feeMinor + p.reserveMinor + p.netMinor, `${method} ${gross}@${scale}`).toBe(gross);
          expect(p.netMinor).toBeGreaterThanOrEqual(0n);
        }
      }
    }
  });

  it('refuses an amount under the minimum', () => {
    expect(() => price('card', 49n, 2)).toThrow(/minimum/);
  });
});

function fresh(method: 'wallet' | 'card', gross = 10_000n): PaymentBuckets {
  const p = price(method, gross, 2);
  return {
    amountMinor: gross,
    feeMinor: p.feeMinor,
    reserveMinor: p.reserveMinor,
    feeRemainingMinor: p.feeMinor,
    reserveRemainingMinor: p.reserveMinor,
    pendingRemainingMinor: p.netMinor,
    refundedMinor: 0n,
  };
}

function apply(b: PaymentBuckets, refund: bigint): PaymentBuckets {
  const s = refundSplit(b, refund);
  return {
    ...b,
    feeRemainingMinor: b.feeRemainingMinor - s.feeBackMinor,
    reserveRemainingMinor: b.reserveRemainingMinor - s.fromReserveMinor,
    pendingRemainingMinor: b.pendingRemainingMinor - s.fromPendingMinor,
    refundedMinor: b.refundedMinor + refund,
  };
}

describe('refundSplit — S25', () => {
  it('reproduces the worked 40.00 refund of the 100.00 wallet payment, before settlement', () => {
    expect(refundSplit(fresh('wallet'), 4_000n)).toEqual({
      feeBackMinor: 60n,
      fromReserveMinor: 400n,
      fromPendingMinor: 3_540n,
      fromSettledMinor: 0n,
    });
  });

  it('a full refund returns the whole fee and leaves every bucket of the payment at zero', () => {
    const s = refundSplit(fresh('card'), 10_000n);
    expect(s).toEqual({ feeBackMinor: 320n, fromReserveMinor: 1_000n, fromPendingMinor: 8_680n, fromSettledMinor: 0n });
  });

  it('partial refunds that add up to the whole return exactly the fee — no cent lost to rounding', () => {
    // Three refunds whose proportional fee shares each round: 1/3 of 1.50.
    let b = fresh('wallet');
    const parts = [3_333n, 3_333n, 3_334n];
    let feeBack = 0n;
    for (const part of parts) {
      feeBack += refundSplit(b, part).feeBackMinor;
      b = apply(b, part);
    }
    expect(feeBack).toBe(150n);
    expect(b).toMatchObject({ feeRemainingMinor: 0n, reserveRemainingMinor: 0n, pendingRemainingMinor: 0n, refundedMinor: 10_000n });
  });

  it('draws from SETTLED once the payment has settled — the merchant covers it from their balance', () => {
    // T+2 has run: pending moved to SETTLED; reserve and fee untouched.
    const settled = { ...fresh('wallet'), pendingRemainingMinor: 0n };
    expect(refundSplit(settled, 4_000n)).toEqual({
      feeBackMinor: 60n,
      fromReserveMinor: 400n,
      fromPendingMinor: 0n,
      fromSettledMinor: 3_540n,
    });
  });

  it('caps the reserve share at what is left of it (a dispute froze some)', () => {
    const drawn = { ...fresh('wallet'), reserveRemainingMinor: 100n };
    const s = refundSplit(drawn, 4_000n);
    expect(s.fromReserveMinor).toBe(100n);
    expect(s.feeBackMinor + s.fromReserveMinor + s.fromPendingMinor + s.fromSettledMinor).toBe(4_000n);
  });

  it('never draws a bucket below zero, and always sums to the refund', () => {
    for (const method of ['wallet', 'card'] as const) {
      for (const first of [1n, 50n, 4_000n, 9_999n]) {
        let b = fresh(method);
        b = apply(b, first);
        const rest = b.amountMinor - b.refundedMinor;
        if (rest === 0n) continue;
        const s = refundSplit(b, rest);
        expect(s.feeBackMinor + s.fromReserveMinor + s.fromPendingMinor + s.fromSettledMinor).toBe(rest);
        const after = apply(b, rest);
        expect(after.feeRemainingMinor, `${method}/${first}`).toBe(0n);
        expect(after.reserveRemainingMinor).toBe(0n);
        expect(after.pendingRemainingMinor).toBe(0n);
      }
    }
  });

  it('refuses a refund of nothing, or of more than is left', () => {
    expect(() => refundSplit(fresh('wallet'), 0n)).toThrow();
    const half = apply(fresh('wallet'), 5_000n);
    expect(() => refundSplit(half, 5_001n)).toThrow(/exceeds/);
  });
});
