import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * How FinFusion signs a webhook, and how a merchant checks one — the whole
 * scheme, in one place, and what `docs/merchant/webhook-signing.md` documents.
 *
 * ## The headers on every delivery
 *
 *     X-FF-Event-Id:          9b2f…               (the event — same on every retry and resend)
 *     X-FF-Event-Type:        payment.succeeded
 *     X-FF-Delivery-Id:       41c7…               (this delivery — new for a resend)
 *     X-FF-Delivery-Attempt:  3
 *     X-FF-Timestamp:         1790622818          (unix seconds, when this attempt was signed)
 *     X-FF-Signature:         t=1790622818, v1=<hex>[, v1=<hex>]
 *
 * The signature header carries the timestamp too (`t=`), in the form doc 12 §7
 * fixes — `X-FF-Signature: t=<ts>,v1=<hmac>` — so a receiver needs one header.
 * `X-FF-Timestamp` repeats it for receivers written against the first version.
 *
 * ## What is signed
 *
 *     <timestamp>.<raw request body>
 *
 * HMAC-SHA256 with the endpoint's signing secret (`whsec_…`), lowercase hex.
 * The receiver must verify against the **raw bytes** it received, before any
 * JSON parsing: re-serialising a parsed body changes whitespace and key order,
 * and the signature with it.
 *
 * ## Why each part is there
 *
 * - **The body** — the event is the thing being vouched for. A forged
 *   `payment.succeeded` is how an attacker ships an order nobody paid for.
 * - **The timestamp** — a captured delivery cannot be replayed later: receivers
 *   refuse anything more than five minutes from their clock. Every attempt is
 *   signed afresh, so a retry an hour later is not refused as stale.
 * - **Several `v1=` values** — while a secret is being rotated the delivery is
 *   signed with the new secret and the old one, so a merchant can deploy the new
 *   secret on their own schedule without dropping an event. A receiver accepts
 *   the delivery if *any* `v1` matches.
 *
 * Unlike a signed API request there is no nonce: the receiver de-duplicates on
 * `X-FF-Event-Id`, which it has to do anyway, because delivery is at least once.
 */
export const WEBHOOK_TOLERANCE_SECONDS = 300;
export const WEBHOOK_SIGNATURE_VERSION = 'v1';

export function webhookStringToSign(timestamp: string, rawBody: string | Buffer): string {
  return `${timestamp}.${typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')}`;
}

function mac(secret: string, timestamp: string, rawBody: string | Buffer): string {
  return createHmac('sha256', secret).update(webhookStringToSign(timestamp, rawBody)).digest('hex');
}

/** The `X-FF-Signature` header for these secrets — `t=` first, then the current secret's `v1`, then the previous one's. */
export function signWebhook(secrets: readonly string[], timestamp: string, rawBody: string | Buffer): string {
  if (secrets.length === 0) throw new Error('a webhook needs at least one signing secret');
  return [`t=${timestamp}`, ...secrets.map((s) => `${WEBHOOK_SIGNATURE_VERSION}=${mac(s, timestamp, rawBody)}`)].join(', ');
}

/** The `t=` of an `X-FF-Signature` header, when it has one. */
export function signatureTimestamp(signatureHeader: string | undefined): string | undefined {
  for (const part of (signatureHeader ?? '').split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('t=')) return trimmed.slice(2);
  }
  return undefined;
}

export type WebhookCheck =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'malformed_timestamp' | 'stale' | 'mismatch' };

/**
 * What a receiver runs — published so the SDK and the integration guide use the
 * same code the tests do. Constant-time per comparison.
 */
export function verifyWebhook(input: {
  secret: string;
  timestamp: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string | Buffer;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): WebhookCheck {
  // The header's own `t=` is the timestamp that was signed; `X-FF-Timestamp` is
  // the same value, accepted on its own for receivers of the first version.
  const timestamp = signatureTimestamp(input.signatureHeader) ?? input.timestamp;
  if (!timestamp || !input.signatureHeader) return { ok: false, reason: 'missing' };
  if (!/^\d{9,11}$/.test(timestamp)) return { ok: false, reason: 'malformed_timestamp' };
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > (input.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS)) {
    return { ok: false, reason: 'stale' };
  }
  const expected = Buffer.from(mac(input.secret, timestamp, input.rawBody), 'utf8');
  for (const part of input.signatureHeader.split(',')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${WEBHOOK_SIGNATURE_VERSION}=`)) continue;
    const given = Buffer.from(trimmed.slice(WEBHOOK_SIGNATURE_VERSION.length + 1).toLowerCase(), 'utf8');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true };
  }
  return { ok: false, reason: 'mismatch' };
}
