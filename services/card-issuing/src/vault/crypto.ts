import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * The cryptographic primitives the vault is built from, and nothing else.
 *
 * Kept in its own file with no NestJS, no database and no logging so that it can
 * be reasoned about — and tested — as pure functions. Everything that decides
 * *who* may decrypt lives in `vault.service.ts`; this file only knows how.
 *
 * ## AES-256-GCM, not CBC
 *
 * GCM is authenticated: a ciphertext that has been altered fails to decrypt
 * rather than decrypting to garbage. For a PAN that distinction is the whole
 * game — CBC would happily return sixteen wrong digits, and the only thing
 * downstream of a vault read is something that trusts the answer.
 *
 * ## A fresh IV per record, never derived from the card id
 *
 * Deriving the IV from something stable (the card id, a counter) is the classic
 * way to lose GCM's security: reusing an (key, IV) pair with GCM does not merely
 * leak equality, it leaks the authentication key. `randomBytes(12)` per record,
 * stored alongside, costs twelve bytes and removes the entire class.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96 bits — the size GCM is specified for.

export interface Sealed {
  ciphertext: string;
  iv: string;
  tag: string;
}

export function keyFromHex(hex: string): Buffer {
  const key = Buffer.from(hex, 'hex');
  // Checked here as well as in the env schema. The schema stops a bad value from
  // the environment; this stops a bad value from anywhere else, including a test
  // that constructs the vault directly.
  if (key.length !== 32) {
    throw new Error(`card vault key must be 32 bytes for AES-256, got ${key.length}`);
  }
  return key;
}

export function seal(plaintext: string, key: Buffer): Sealed {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

export function open(sealed: Sealed, key: Buffer): string {
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  // `final()` throws if the tag does not verify. Deliberately not caught here:
  // a failed authentication means the row was tampered with or the key is wrong,
  // and both are incidents, not conditions to handle.
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

/**
 * The shapes the `card_vault` CHECK constraints refuse (`vault_pan_not_plaintext`
 * and `vault_cvv_not_plaintext` in 0001_cards.sql), mirrored here.
 */
export const PLAINTEXT_PAN = /^[0-9]{12,19}$/;
export const PLAINTEXT_CVV = /^[0-9]{3,4}$/;

const MAX_SEAL_ATTEMPTS = 8;

/**
 * Seals, and seals again under a fresh IV while the ciphertext happens to have
 * the shape of a plaintext.
 *
 * ## Why this is needed (Phase 0–7 audit)
 *
 * GCM is a stream mode: the ciphertext is as long as the plaintext. A 3-digit
 * CVV seals to 3 bytes, which base64 writes as exactly 4 characters, and base64
 * includes the ten digits. So about one card in 1,677 — (10/64)^4 — got a
 * ciphertext made only of digits, the database's plaintext guard took it for a
 * plaintext CVV, and the card creation failed with a 500. The integration suite
 * found it by chance.
 *
 * The guard is right to exist and keeps its meaning; the ciphertext is what
 * gives way. Discarding a ciphertext and sealing under another random IV costs
 * nothing in GCM's security — what matters is that no IV is reused under the
 * key, and each attempt draws a fresh one. The only thing the retry reveals is
 * that a stored ciphertext is not all digits, which the column constraint
 * already says in public.
 *
 * Eight attempts: the chance of eight all-digit draws in a row is about 1e-26,
 * so reaching the throw means the sealer is broken, not unlucky.
 */
export function sealUnlike(
  plaintext: string,
  key: Buffer,
  shape: RegExp,
  sealer: (plaintext: string, key: Buffer) => Sealed = seal,
): Sealed {
  for (let attempt = 0; attempt < MAX_SEAL_ATTEMPTS; attempt++) {
    const sealed = sealer(plaintext, key);
    if (!shape.test(sealed.ciphertext)) return sealed;
  }
  throw new Error(`could not seal to a ciphertext unlike a plaintext in ${MAX_SEAL_ATTEMPTS} attempts`);
}

// --- PIN hashing -------------------------------------------------------------

/**
 * scrypt, with the salt stored in the encoded output.
 *
 * A PIN is four digits: ten thousand possibilities. No hash makes that hard to
 * brute-force offline, which is exactly why the cost parameter matters and why
 * the real defence is that the hash never leaves the service and attempts are
 * rate-limited. What hashing buys is that a database dump does not hand over
 * every customer's PIN in plaintext — which is worth having, and is not the same
 * as claiming the PIN is safe.
 */
const SCRYPT_N = 16384;
const SCRYPT_r = 8;
const SCRYPT_p = 1;
const SCRYPT_KEYLEN = 32;

export function hashPin(pin: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(pin, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p });
  return `scrypt$${SCRYPT_N}$${SCRYPT_r}$${SCRYPT_p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

export function verifyPin(pin: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, salt, expected] = parts;
  const derived = scryptSync(pin, Buffer.from(salt, 'base64'), SCRYPT_KEYLEN, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  const expectedBuf = Buffer.from(expected, 'base64');
  // Length check first: `timingSafeEqual` throws on a length mismatch, and
  // letting that throw would turn a wrong-length hash into a 500.
  if (expectedBuf.length !== derived.length) return false;
  return timingSafeEqual(derived, expectedBuf);
}

// --- Card number generation --------------------------------------------------

/**
 * Luhn check digit. Simulated PANs are Luhn-valid because every real card
 * validator checks it, and a test card that fails the check would make the web
 * and mobile forms behave differently from production for reasons that have
 * nothing to do with the code under test.
 */
export function luhnCheckDigit(partial: string): number {
  let sum = 0;
  let double = true; // the check digit position means the last body digit doubles
  for (let i = partial.length - 1; i >= 0; i--) {
    let d = partial.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return (10 - (sum % 10)) % 10;
}

export function isLuhnValid(pan: string): boolean {
  if (!/^[0-9]+$/.test(pan) || pan.length < 2) return false;
  return luhnCheckDigit(pan.slice(0, -1)) === pan.charCodeAt(pan.length - 1) - 48;
}

/**
 * IINs reserved for testing by the schemes themselves.
 *
 * `4242…` (Visa) and `5555…` (Mastercard) are the industry's well-known test
 * ranges. Using them rather than inventing a prefix means nobody can mistake a
 * number from this system for a live card, which is a safety property and not a
 * cosmetic one.
 */
const TEST_IIN = { visa: '424242', mastercard: '555555' } as const;

export function generatePan(scheme: 'visa' | 'mastercard'): string {
  const body = TEST_IIN[scheme] + randomDigits(16 - TEST_IIN[scheme].length - 1);
  return body + String(luhnCheckDigit(body));
}

export function generateCvv(): string {
  return randomDigits(3);
}

/**
 * A network token: what the merchant and the network see.
 *
 * Deliberately not derived from the PAN. A token that is a function of the card
 * number is a PAN in a costume — anyone who learns the function has every card.
 */
export function generateNetworkToken(): string {
  return `tok_${randomBytes(16).toString('hex')}`;
}

function randomDigits(n: number): string {
  // `randomInt`-free so this stays synchronous and dependency-light; modulo bias
  // over a 0-255 byte into 10 values is irrelevant for a simulated card number,
  // and the bytes are still from a CSPRNG.
  const bytes = randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += String(bytes[i] % 10);
  return out;
}
