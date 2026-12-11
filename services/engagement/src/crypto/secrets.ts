import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

/** `n` random decimal digits, from the CSPRNG — agent codes and one-time codes. */
export function randomDigits(n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) out += String(randomInt(0, 10));
  return out;
}

/** A one-time code is stored only as this hash, salted with what it was issued for. */
export function hashCode(code: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

/** Constant-time equality of two hex hashes of the same length. */
export function hashesMatch(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Whether a caller's `x-internal-key` is the configured one, in constant time —
 * the merchant service's helper (Phase 6 threat model), from the start here.
 */
export function internalKeyMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
