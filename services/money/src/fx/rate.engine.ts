/**
 * Deterministic live-sim rate engine. Every asset has a USD reference anchor;
 * cross rates derive from anchors and drift smoothly over time (two summed
 * sine waves per asset — continuous, bounded ±~1.2%, no RNG state to persist).
 *
 * INVARIANT: every code in `ASSET_SEED` must appear here. A registered asset
 * with no anchor makes `midRate` throw, which breaks the net-worth calculation
 * for anyone holding it — so `rate.engine.spec.ts` asserts the two lists match.
 */
const USD_ANCHOR: Record<string, number> = {
  USD: 1,
  PKR: 0.0036, // 1 PKR ≈ $0.0036 (≈278 PKR/USD)
  EUR: 1.09,
  GBP: 1.28,
  AED: 0.2723,
  SAR: 0.2666,
  TRY: 0.0305,
  INR: 0.012,
  CNY: 0.1382,
  JPY: 0.0065,
  CAD: 0.7345,
  AUD: 0.665,
  CHF: 1.13,
  SGD: 0.745,
  MYR: 0.225,
  BDT: 0.0084,
  QAR: 0.2747,
  EGP: 0.0206,
  ZAR: 0.055,
  NGN: 0.00062,
  KRW: 0.00072,
  KWD: 3.26,
  BTC: 67000,
  ETH: 3500,
  USDT: 1,
  USDC: 1,
  BNB: 590,
  SOL: 150,
  XRP: 0.52,
  ADA: 0.44,
  DOGE: 0.14,
  TRX: 0.12,
  DOT: 6.2,
  MATIC: 0.72,
};

function drift(asset: string, at: Date): number {
  let seed = 0;
  for (const ch of asset) seed = (seed * 31 + ch.charCodeAt(0)) % 100000;
  const t = at.getTime() / 1000;
  const wave1 = Math.sin(t / 97 + seed) * 0.008; // ±0.8%, ~10-min period
  const wave2 = Math.sin(t / 11 + seed * 2) * 0.004; // ±0.4%, ~70-s period
  return 1 + wave1 + wave2;
}

/** Mid-market rate FROM→TO as a decimal string with 12 significant decimals. */
export function midRate(from: string, to: string, at = new Date()): string {
  const a = USD_ANCHOR[from];
  const b = USD_ANCHOR[to];
  if (!a || !b) throw new Error(`No reference rate for ${from}->${to}`);
  const rate = (a * drift(from, at)) / (b * drift(to, at));
  return rate.toFixed(12);
}

export function supportedPairs(): string[] {
  return Object.keys(USD_ANCHOR);
}
