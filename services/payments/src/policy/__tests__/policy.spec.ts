import { describe, expect, it } from 'vitest';
import { ALL_TIERS, isKnownTier, limitsFor, type Tier } from '../tier-limits.js';
import { feeFromBps } from '../fee.policy.js';
import { usdFormat } from '../risk.service.js';

describe('Tier limits', () => {
  it('gives every declared tier a complete set of limits', () => {
    for (const tier of ALL_TIERS) {
      const l = limitsFor(tier);
      expect(l.perTransactionUsdMinor > 0n, tier).toBe(true);
      expect(l.dailyUsdMinor > 0n, tier).toBe(true);
      expect(l.monthlyUsdMinor > 0n, tier).toBe(true);
    }
  });

  it('keeps the ladder monotonic — a higher tier is never more restricted', () => {
    const ordered: Tier[] = ['tier0', 'tier1', 'tier2'];
    for (let i = 1; i < ordered.length; i++) {
      const lower = limitsFor(ordered[i - 1]);
      const higher = limitsFor(ordered[i]);
      expect(higher.perTransactionUsdMinor > lower.perTransactionUsdMinor).toBe(true);
      expect(higher.dailyUsdMinor > lower.dailyUsdMinor).toBe(true);
      expect(higher.monthlyUsdMinor > lower.monthlyUsdMinor).toBe(true);
    }
  });

  it('keeps each window consistent: per-transaction <= daily <= monthly', () => {
    for (const tier of ALL_TIERS) {
      const l = limitsFor(tier);
      expect(l.perTransactionUsdMinor <= l.dailyUsdMinor, tier).toBe(true);
      expect(l.dailyUsdMinor <= l.monthlyUsdMinor, tier).toBe(true);
    }
  });

  it('falls back to the most restrictive tier for anything unrecognised', () => {
    // The failure mode this guards against is a token from a newer build
    // carrying a tier this one has never heard of. Defaulting to "unlimited"
    // would turn an unknown string into a bypass.
    for (const bogus of [undefined, '', 'gold', 'TIER2', 'admin', 'tier3']) {
      expect(limitsFor(bogus)).toEqual(limitsFor('tier0'));
    }
  });

  it('recognises exactly the tiers the auth service can issue', () => {
    expect([...ALL_TIERS]).toEqual(['tier0', 'tier1', 'tier2', 'business']);
    expect(isKnownTier('tier1')).toBe(true);
    expect(isKnownTier('platinum')).toBe(false);
  });
});

describe('Fee policy', () => {
  it('is zero when no fee is configured', () => {
    expect(feeFromBps(100_00n, 0)).toBe(0n);
    expect(feeFromBps(100_00n, -5)).toBe(0n);
  });

  it('computes basis points exactly', () => {
    expect(feeFromBps(100_00n, 50)).toBe(50n); // 0.5% of $100 = $0.50
    expect(feeFromBps(1_000_00n, 25)).toBe(250n); // 0.25% of $1000 = $2.50
  });

  it('rounds down, never up — the platform does not collect rounding dust', () => {
    // 0.5% of 1 cent is 0.005 cents. Rounding that up to a whole cent would
    // charge a 50% fee on the smallest possible payment.
    expect(feeFromBps(1n, 50)).toBe(0n);
    expect(feeFromBps(199n, 50)).toBe(0n);
    expect(feeFromBps(201n, 50)).toBe(1n);
  });

  it('never lets the fee reach the amount (ledger invariant I2)', () => {
    // A fee equal to the transfer would leave a zero-value posting, which the
    // ledger refuses — so the cap belongs here, before the entry is built.
    expect(feeFromBps(100n, 10_000)).toBe(99n);
    expect(feeFromBps(1n, 10_000)).toBe(0n);
  });

  it('handles zero and huge amounts without overflowing', () => {
    expect(feeFromBps(0n, 50)).toBe(0n);
    const huge = 10n ** 30n;
    expect(feeFromBps(huge, 50)).toBe(huge / 200n);
  });
});

describe('usdFormat', () => {
  it('renders cents as money a person can read', () => {
    expect(usdFormat(0n)).toBe('$0.00');
    expect(usdFormat(5n)).toBe('$0.05');
    expect(usdFormat(123_45n)).toBe('$123.45');
    expect(usdFormat(1_234_567_89n)).toBe('$1,234,567.89');
  });

  it('keeps the sign outside the currency symbol', () => {
    expect(usdFormat(-42n)).toBe('-$0.42');
  });
});
