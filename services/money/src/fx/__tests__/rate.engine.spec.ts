import { describe, it, expect } from 'vitest';
import { midRate, supportedPairs } from '../rate.engine.js';
import { ASSET_SEED } from '../../assets/registry.js';

const at2 = new Date('2026-01-01T00:00:00Z');

/** Rate engine: deterministic, continuous, bounded drift. */
describe('FX rate engine', () => {
  const at = new Date('2026-01-01T00:00:00Z');

  it('is deterministic for a given timestamp', () => {
    expect(midRate('USD', 'PKR', at)).toBe(midRate('USD', 'PKR', at));
  });

  it('produces sane anchors (USD/PKR near 278)', () => {
    const r = Number(midRate('USD', 'PKR', at));
    expect(r).toBeGreaterThan(260);
    expect(r).toBeLessThan(295);
  });

  it('is self-consistent: A→B is the reciprocal of B→A', () => {
    const ab = Number(midRate('USD', 'PKR', at));
    const ba = Number(midRate('PKR', 'USD', at));
    expect(ab * ba).toBeCloseTo(1, 6);
  });

  it('is transitive through a third asset (no arbitrage in the sim)', () => {
    const usdPkr = Number(midRate('USD', 'PKR', at));
    const usdEur = Number(midRate('USD', 'EUR', at));
    const eurPkr = Number(midRate('EUR', 'PKR', at));
    expect(usdEur * eurPkr).toBeCloseTo(usdPkr, 4);
  });

  it('returns 1 for an asset against itself', () => {
    expect(Number(midRate('USD', 'USD', at))).toBeCloseTo(1, 9);
  });

  it('stays bounded: a cross rate never leaves its designed band', () => {
    // Each asset drifts within 1 ± 0.012 (0.8% + 0.4% waves). A cross rate is a
    // ratio of two such drifts, so worst case is 1.012/0.988 ÷ 0.988/1.012 ≈ ±5%.
    const base = Number(midRate('BTC', 'USD', at));
    for (let i = 1; i <= 60; i++) {
      const later = Number(midRate('BTC', 'USD', new Date(at.getTime() + i * 30_000)));
      expect(Math.abs(later - base) / base).toBeLessThan(0.05);
    }
  });

  it('is continuous: second-by-second the rate never jumps', () => {
    // The fast component has a ~69 s period, so 30 s sampling sits at Nyquist and
    // consecutive sparkline points can legitimately step. Continuity is a
    // property of the function itself, so assert it at 1 s resolution.
    let prev = Number(midRate('BTC', 'USD', at));
    for (let i = 1; i <= 120; i++) {
      const next = Number(midRate('BTC', 'USD', new Date(at.getTime() + i * 1_000)));
      expect(Math.abs(next - prev) / prev).toBeLessThan(0.001); // no discontinuities
      prev = next;
    }
  });

  it('moves over time (rates are not frozen)', () => {
    const a = Number(midRate('BTC', 'USD', at));
    const b = Number(midRate('BTC', 'USD', new Date(at.getTime() + 300_000)));
    expect(a).not.toBe(b);
  });

  it('throws for unknown assets and covers the seeded set', () => {
    expect(() => midRate('XYZ', 'USD', at)).toThrow();
    expect(supportedPairs().length).toBeGreaterThanOrEqual(24);
    expect(supportedPairs()).toContain('BTC');
  });
});


describe('rate engine ↔ asset registry coverage', () => {
  it('every registered asset has a USD anchor', () => {
    // Without this, adding an asset to the registry and forgetting the anchor
    // makes midRate throw at runtime — which breaks the net-worth calculation
    // for every user holding it, and only shows up in production.
    const anchored = new Set(supportedPairs());
    const missing = ASSET_SEED.filter((a) => !anchored.has(a.code)).map((a) => a.code);
    expect(missing).toEqual([]);
  });

  it('every anchor corresponds to a registered asset', () => {
    const registered = new Set(ASSET_SEED.map((a) => a.code));
    const orphaned = supportedPairs().filter((code) => !registered.has(code));
    expect(orphaned).toEqual([]);
  });

  it('meets the P02 minimum of 20+ fiat assets', () => {
    expect(ASSET_SEED.filter((a) => a.type === 'fiat').length).toBeGreaterThanOrEqual(20);
  });

  it('quotes a sane rate for every registered pair against USD', () => {
    for (const a of ASSET_SEED) {
      if (a.code === 'USD') continue;
      const rate = Number(midRate(a.code, 'USD', at2));
      expect(Number.isFinite(rate)).toBe(true);
      expect(rate).toBeGreaterThan(0);
    }
  });
});
