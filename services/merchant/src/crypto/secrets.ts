import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * AES-256-GCM for the secrets this service must read back — API-key secrets and
 * webhook signing secrets. The card vault's construction (ADR-012): a fresh
 * 96-bit IV per record, the auth tag stored beside the ciphertext, and a tag
 * that fails to verify thrown rather than handled, because it means tampering
 * or the wrong key and both are incidents.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

export interface Sealed {
  ciphertext: string;
  iv: string;
  tag: string;
}

export function keyFromHex(hex: string): Buffer {
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) throw new Error(`merchant secret key must be 32 bytes for AES-256, got ${key.length}`);
  return key;
}

export function seal(plaintext: string, key: Buffer): Sealed {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

export function open(sealed: Sealed, key: Buffer): string {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Random base62, one `randomInt` per character — uniform, where
 * `bytes % 62` would favour the first eight characters and quietly shave
 * entropy off every key.
 */
export function randomBase62(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += BASE62[randomInt(62)];
  return out;
}

/**
 * Whether a caller's `x-internal-key` is the configured one, in constant time.
 *
 * Both sides are hashed first so the comparison is over equal-length buffers and
 * leaks neither the key's content nor its length through timing — a plain `!==`
 * returns at the first differing character. Found by the Phase 6 threat model
 * (`docs/threat-model/m06-merchant.md`, Spoofing).
 */
export function internalKeyMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
