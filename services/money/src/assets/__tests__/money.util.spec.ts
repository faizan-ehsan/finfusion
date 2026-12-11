import { describe, it, expect } from 'vitest';
import { toMinor, toMajor, mulRate } from '../money.util.js';
import { ASSET_SEED } from '../registry.js';

/** ADR-006 — integer minor units. These tests are the contract. */
describe('money.util — minor-unit conversion', () => {
  it('converts major → minor at every scale in the registry', () => {
    expect(toMinor('10000', 2)).toBe(1_000_000n); // USD $10,000 → cents
    expect(toMinor('0.1', 8)).toBe(10_000_000n); // BTC 0.1 → sats
    expect(toMinor('2', 9)).toBe(2_000_000_000n); // ETH
    expect(toMinor('5000', 6)).toBe(5_000_000_000n); // USDT
    expect(toMinor('1500', 0)).toBe(1500n); // JPY has no minor unit
    expect(toMinor('1', 10)).toBe(10_000_000_000n); // DOT
  });

  it('round-trips losslessly for all seeded assets', () => {
    for (const a of ASSET_SEED) {
      const sample = a.scale === 0 ? '12345' : '12345.' + '1'.repeat(a.scale);
      expect(toMajor(toMinor(sample, a.scale), a.scale)).toBe(sample);
    }
  });

  it('pads and trims correctly', () => {
    expect(toMinor('1.5', 2)).toBe(150n); // pad to full scale
    expect(toMajor(150n, 2)).toBe('1.50');
    expect(toMajor(5n, 8)).toBe('0.00000005'); // 5 sats
    expect(toMajor(0n, 2)).toBe('0.00');
  });

  it('rejects amounts with more precision than the asset allows', () => {
    expect(() => toMinor('0.001', 2)).toThrow(); // sub-cent USD
    expect(() => toMinor('0.1', 0)).toThrow(); // fractional JPY
  });

  it('rejects non-numeric input', () => {
    for (const bad of ['abc', '', '1.2.3', '-5', '1e5']) {
      expect(() => toMinor(bad, 2)).toThrow();
    }
  });

  it('avoids the float trap that motivated ADR-006', () => {
    // 0.1 + 0.2 !== 0.3 in float64; in minor units it is exact.
    expect(toMinor('0.1', 2) + toMinor('0.2', 2)).toBe(toMinor('0.3', 2));
    // and at crypto precision, where float64 loses digits entirely
    const big = toMinor('99999999.99999999', 8);
    expect(toMajor(big, 8)).toBe('99999999.99999999');
  });
});

describe('money.util — mulRate (FX quote math)', () => {
  it('converts USD → PKR across equal scales', () => {
    // 100.00 USD (10000 cents) at 278.50 → 27,850.00 PKR (2,785,000 paisa)
    expect(mulRate(10_000n, 2, '278.50', 2)).toBe(2_785_000n);
  });

  it('handles a scale increase (USD → BTC)', () => {
    // 67,000.00 USD at rate 0.00001492537 BTC/USD ≈ 1.0 BTC (1e8 sats)
    const sats = mulRate(6_700_000n, 2, '0.00001492537', 8);
    expect(sats).toBeGreaterThan(99_000_000n);
    expect(sats).toBeLessThan(101_000_000n);
  });

  it('handles a scale decrease (BTC → USD)', () => {
    // 0.1 BTC (1e7 sats) at 67,000 USD/BTC → 6,700.00 USD (670000 cents)
    expect(mulRate(10_000_000n, 8, '67000', 2)).toBe(670_000n);
  });

  it('floors rather than rounding up — never creates value', () => {
    // 1 cent at rate 0.999 → 0.00999 cents → floors to 0
    expect(mulRate(1n, 2, '0.999', 2)).toBe(0n);
    // 3 units at rate 1/3-ish must not round up
    expect(mulRate(10n, 2, '0.33333333', 2)).toBe(3n);
  });

  it('is exact for integer rates', () => {
    expect(mulRate(1_000n, 2, '3', 2)).toBe(3_000n);
  });

  it('stays exact at very large magnitudes (no float64 loss)', () => {
    // 1,000,000,000.00 USD at 278.5 — beyond float64 safe-integer territory once scaled
    const out = mulRate(100_000_000_000n, 2, '278.5', 2);
    expect(out).toBe(27_850_000_000_000n);
  });
});

describe('asset registry', () => {
  // Asserting the P02 requirement ("fiat (20+) + crypto") rather than a magic
  // total, so adding an asset doesn't fail a test that was never about the count.
  it('meets the P02 minimum: 20+ fiat plus crypto, all codes unique', () => {
    const fiat = ASSET_SEED.filter((a) => a.type === 'fiat');
    const crypto = ASSET_SEED.filter((a) => a.type === 'crypto');
    expect(fiat.length).toBeGreaterThanOrEqual(20);
    expect(crypto.length).toBeGreaterThan(0);

    const codes = new Set(ASSET_SEED.map((a) => a.code));
    expect(codes.size).toBe(ASSET_SEED.length);
    for (const a of ASSET_SEED) {
      expect(a.scale).toBeGreaterThanOrEqual(0);
      expect(a.scale).toBeLessThanOrEqual(18);
      expect(['fiat', 'crypto']).toContain(a.type);
      expect(a.code).toMatch(/^[A-Z]{2,6}$/);
      expect(a.symbol.length).toBeGreaterThan(0);
    }
  });

  it('uses the real decimal count for non-2-decimal currencies', () => {
    // Getting these wrong silently scales real money by 10-1000.
    const scaleOf = (c: string) => ASSET_SEED.find((a) => a.code === c)?.scale;
    expect(scaleOf('JPY')).toBe(0); // zero-decimal
    expect(scaleOf('KRW')).toBe(0); // zero-decimal
    expect(scaleOf('KWD')).toBe(3); // three-decimal (fils)
    expect(scaleOf('USD')).toBe(2);
  });

  it('gives every asset a tier-limit group (M02 §4)', () => {
    const valid = new Set(['fiat_major', 'fiat_local', 'crypto_volatile', 'crypto_stable']);
    for (const a of ASSET_SEED) {
      expect(valid.has(a.limitGroup), `${a.code} has group ${a.limitGroup}`).toBe(true);
      // A stablecoin behaves like fiat for limit purposes; a volatile coin doesn't.
      if (a.type === 'fiat') expect(a.limitGroup.startsWith('fiat_')).toBe(true);
      else expect(a.limitGroup.startsWith('crypto_')).toBe(true);
    }
    expect(ASSET_SEED.find((a) => a.code === 'USDT')!.limitGroup).toBe('crypto_stable');
    expect(ASSET_SEED.find((a) => a.code === 'BTC')!.limitGroup).toBe('crypto_volatile');
    expect(ASSET_SEED.find((a) => a.code === 'USD')!.limitGroup).toBe('fiat_major');
    expect(ASSET_SEED.find((a) => a.code === 'PKR')!.limitGroup).toBe('fiat_local');
  });

  it('gives crypto assets a chain and fiat none', () => {
    for (const a of ASSET_SEED) {
      if (a.type === 'crypto') expect(a.chain).toBeTruthy();
      else expect(a.chain).toBeUndefined();
    }
  });
});
