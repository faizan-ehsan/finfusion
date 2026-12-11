import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSET_SEED } from '../../assets/registry.js';
import { toMinor } from '../../assets/money.util.js';

/**
 * The P02 acceptance criterion is "new user auto-funded **per config**", which
 * makes the configured amounts part of the specification rather than a
 * placeholder. They had silently drifted (PKR 1M instead of 2.5M, EUR missing
 * entirely, BTC 0.1 instead of 0.5, ETH 2 instead of 5, USDT 5k instead of 10k)
 * because a second config form was added that overrode the first. This test
 * pins the shipped `.env` to the roadmap so it cannot drift again unnoticed.
 */
const SPEC_GRANTS: Record<string, string> = {
  USD: '10000',
  PKR: '2500000',
  EUR: '5000',
  BTC: '0.5',
  ETH: '5',
  USDT: '10000',
};

const repoRoot = join(process.cwd(), '..', '..');

function envGrants(file: string): Record<string, string> {
  const text = readFileSync(join(repoRoot, file), 'utf8');
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue; // commented-out overrides don't count
    const m = trimmed.match(/^DEMO_FUNDING_([A-Z]+)\s*=\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

describe('demo funding configuration', () => {
  for (const file of ['.env', '.env.example']) {
    it(`${file} matches the P02 grant table exactly`, () => {
      expect(envGrants(file)).toEqual(SPEC_GRANTS);
    });
  }

  it('ships no active DEMO_FUNDING override that would mask the per-asset vars', () => {
    for (const file of ['.env', '.env.example']) {
      const active = readFileSync(join(repoRoot, file), 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^DEMO_FUNDING\s*=/.test(l));
      expect(active, `${file} has an uncommented DEMO_FUNDING= line`).toEqual([]);
    }
  });

  it('every granted asset exists in the registry', () => {
    const codes = new Set(ASSET_SEED.map((a) => a.code));
    for (const code of Object.keys(SPEC_GRANTS)) {
      expect(codes.has(code), `${code} is granted but not registered`).toBe(true);
    }
  });

  it('every grant converts to a positive integer minor amount', () => {
    for (const [code, major] of Object.entries(SPEC_GRANTS)) {
      const asset = ASSET_SEED.find((a) => a.code === code)!;
      const minor = toMinor(major, asset.scale);
      expect(minor > 0n, `${code} grant ${major} produced ${minor}`).toBe(true);
    }
  });

  it('fractional grants survive the scale (no truncation to zero)', () => {
    // BTC 0.5 at scale 8 must be 50_000_000 sats, not 0.
    expect(toMinor('0.5', 8)).toBe(50_000_000n);
    expect(toMinor('5', 9)).toBe(5_000_000_000n);
  });
});
