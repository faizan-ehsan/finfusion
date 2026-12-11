import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * How a merchant signs a request to the server API — the whole scheme, in one
 * place, and the thing the integration guide documents.
 *
 * ## The headers
 *
 *     X-FF-Key:        ffk_test_…                 (the key id — public)
 *     X-FF-Timestamp:  1790622818                 (unix seconds)
 *     X-FF-Nonce:      8f3c0d6e2b9a4f11           (unique per request, 16–64 of [A-Za-z0-9_-])
 *     X-FF-Signature:  v1=<hex>                   (HMAC-SHA256, lowercase hex)
 *
 * ## What is signed
 *
 *     <timestamp>.<nonce>.<METHOD>.<path with query>.<sha256 hex of the raw body>
 *
 * e.g. `1790622818.8f3c0d6e2b9a4f11.POST./api/v1/merchant-api/refunds.e3b0c442…`.
 * The body is hashed rather than inlined so a large body does not make the
 * string to sign large; an empty body hashes like any other.
 *
 * ## Why each part is there
 *
 * - **Timestamp** — a request is valid for five minutes either side of the
 *   server's clock. Outside that it is refused as stale.
 * - **Nonce** — inside the window, the server remembers every nonce a key has
 *   used and refuses a repeat. It is what makes replay protection possible
 *   *without* refusing legitimate duplicates: the first version had no nonce
 *   and keyed replays on the signature, so two identical `GET`s in the same
 *   second — a poll, a retry — signed identically and the second was refused.
 *   The live walk found it by making a dozen requests inside one second.
 * - **Method and path** — without them a signed `GET /orders/1` could be
 *   re-sent as `POST /refunds`. The path includes the query, so `?limit=10`
 *   cannot become `?limit=100`.
 * - **Body hash** — the amount of a charge is in the body. Signing only the
 *   headers would let anyone who saw a request re-send it with another amount.
 *
 * The header is `v1=`-versioned, and several `v1=` values may be sent
 * comma-separated, so a merchant rotating their secret can sign with both.
 */
export const TOLERANCE_SECONDS = 300;
export const SIGNATURE_VERSION = 'v1';
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export function bodyHash(raw: Buffer | string | undefined): string {
  return createHash('sha256').update(raw ?? '').digest('hex');
}

export function stringToSign(
  timestamp: string,
  nonce: string,
  method: string,
  pathWithQuery: string,
  rawBody: Buffer | string | undefined,
): string {
  return `${timestamp}.${nonce}.${method.toUpperCase()}.${pathWithQuery}.${bodyHash(rawBody)}`;
}

export function signRequest(
  secret: string,
  timestamp: string,
  nonce: string,
  method: string,
  pathWithQuery: string,
  rawBody?: Buffer | string,
): string {
  const mac = createHmac('sha256', secret).update(stringToSign(timestamp, nonce, method, pathWithQuery, rawBody)).digest('hex');
  return `${SIGNATURE_VERSION}=${mac}`;
}

/** Every `v1=` value in the header, lowercased. Unknown versions are ignored, not errors. */
export function signaturesIn(header: string): string[] {
  return header
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${SIGNATURE_VERSION}=`))
    .map((part) => part.slice(SIGNATURE_VERSION.length + 1).toLowerCase())
    .filter((hex) => /^[0-9a-f]{64}$/.test(hex));
}

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'malformed_timestamp' | 'malformed_nonce' | 'stale' | 'mismatch' };

/**
 * Checks a request's signature. Constant-time per comparison, so the response
 * time says nothing about how many leading characters were right. Whether the
 * nonce has been used before is the caller's question — it needs storage.
 */
export function verifyRequest(input: {
  secret: string;
  timestamp: string | undefined;
  nonce: string | undefined;
  signatureHeader: string | undefined;
  method: string;
  pathWithQuery: string;
  rawBody: Buffer | string | undefined;
  nowSeconds?: number;
}): SignatureCheck {
  if (!input.timestamp || !input.nonce || !input.signatureHeader) return { ok: false, reason: 'missing' };
  if (!/^\d{9,11}$/.test(input.timestamp)) return { ok: false, reason: 'malformed_timestamp' };
  if (!NONCE_PATTERN.test(input.nonce)) return { ok: false, reason: 'malformed_nonce' };
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(input.timestamp)) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale' };

  const expected = Buffer.from(
    createHmac('sha256', input.secret)
      .update(stringToSign(input.timestamp, input.nonce, input.method, input.pathWithQuery, input.rawBody))
      .digest('hex'),
    'utf8',
  );
  for (const candidate of signaturesIn(input.signatureHeader)) {
    const given = Buffer.from(candidate, 'utf8');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true };
  }
  return { ok: false, reason: 'mismatch' };
}
