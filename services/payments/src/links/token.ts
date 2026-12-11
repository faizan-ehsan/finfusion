import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Signed, expiring payment-link tokens (M03 §1 security: "link tokens signed +
 * expiring").
 *
 * A token carries the link id and an expiry, signed with HMAC-SHA256:
 *
 *     <base64url(v1.linkId.expiryEpochSeconds)>.<base64url(signature)>
 *
 * ## Why sign, when a long random id would already be unguessable?
 *
 * `GET /links/:token` and `POST /links/:token/pay` are the only
 * **unauthenticated** endpoints in the system that touch money, so they are the
 * one place a stranger can generate database load at will. Verifying a
 * signature costs a few microseconds of CPU and no I/O, so a forged or mangled
 * token is rejected before it ever reaches Postgres. The expiry lives inside
 * the signed payload for the same reason: an expired link is refused without a
 * query.
 *
 * ## What the signature does *not* do
 *
 * It cannot revoke. A cancelled link's token still verifies, so status is
 * always re-checked in the database before money moves. Statelessness is an
 * optimisation on the rejection path, never the authority on the accept path.
 */

const VERSION = 'v1';

/** Truncated to 24 bytes — 192 bits of forgery resistance, URL-friendly length. */
const SIG_BYTES = 24;

function secret(): string {
  const value = process.env.LINK_TOKEN_SECRET;
  if (!value || value.length < 16) {
    // Refusing to start is the right failure. A default secret would mean every
    // deployment that forgot to set one shares a forgeable key, and the symptom
    // — links that work — looks exactly like success.
    throw new Error(
      'LINK_TOKEN_SECRET must be set to at least 16 characters. ' +
        'Payment-link tokens are unforgeable only if this is secret.',
    );
  }
  return value;
}

function sign(payload: string): Buffer {
  return createHmac('sha256', secret()).update(payload).digest().subarray(0, SIG_BYTES);
}

const b64 = (input: Buffer | string): string =>
  (typeof input === 'string' ? Buffer.from(input, 'utf8') : input).toString('base64url');

/** Mints a token for a link. */
export function mintLinkToken(linkId: string, expiresAt: Date): string {
  const payload = `${VERSION}.${linkId}.${Math.floor(expiresAt.getTime() / 1000)}`;
  return `${b64(payload)}.${b64(sign(payload))}`;
}

export type TokenFailure = 'malformed' | 'bad_signature' | 'expired';

export type TokenResult =
  | { ok: true; linkId: string; expiresAt: Date }
  | { ok: false; reason: TokenFailure };

/**
 * Verifies a token without touching the database.
 *
 * Distinguishes malformed from forged from expired for *logging*, but every
 * caller collapses all three into the same 404. Telling an attacker which of
 * the three they hit is free information about the token format.
 */
export function verifyLinkToken(token: string, now = new Date()): TokenResult {
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed' };

  let payload: string;
  let provided: Buffer;
  try {
    payload = Buffer.from(parts[0], 'base64url').toString('utf8');
    provided = Buffer.from(parts[1], 'base64url');
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const fields = payload.split('.');
  if (fields.length !== 3 || fields[0] !== VERSION) return { ok: false, reason: 'malformed' };

  const expected = sign(payload);
  // Length is checked first because `timingSafeEqual` throws on a mismatch
  // rather than returning false, and a thrown exception is itself a timing
  // signal.
  if (provided.length !== expected.length) return { ok: false, reason: 'bad_signature' };
  if (!timingSafeEqual(provided, expected)) return { ok: false, reason: 'bad_signature' };

  const seconds = Number(fields[2]);
  if (!Number.isFinite(seconds)) return { ok: false, reason: 'malformed' };
  const expiresAt = new Date(seconds * 1000);
  if (expiresAt.getTime() <= now.getTime()) return { ok: false, reason: 'expired' };

  return { ok: true, linkId: fields[1], expiresAt };
}

/**
 * A per-attempt id for a guest payment.
 *
 * Registered payers supply their own `Idempotency-Key`; a guest cannot be
 * relied on to, and two strangers paying the same reusable link must not
 * collide. One is minted server-side and returned so a client that retries can
 * echo it back.
 */
export function newGuestPaymentId(): string {
  return randomBytes(16).toString('hex');
}
