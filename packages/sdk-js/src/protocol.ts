/**
 * The conversation between the SDK, running on a merchant's page, and the
 * hosted checkout it opens in a popup (P6.9). One module, imported by both
 * sides — the SDK and `apps/web`'s `/checkout/[id]` — so the two cannot drift.
 *
 * ## Why a popup, and what crosses
 *
 * The checkout runs top-level in its own window, on FinFusion's origin: the
 * customer signs in there, answers 3-D Secure there, and no merchant page can
 * frame it, restyle it or read it. All that crosses back is a small message —
 * "ready", "completed", "canceled", "expired" — with the session and payment
 * ids, which anyone holding the session id can already read from the public
 * checkout API. So the message carries nothing a merchant page could misuse,
 * and a merchant must still confirm the payment from its server (a webhook, or
 * `GET /merchant-api/payments/:id`) before it ships anything.
 *
 * ## Who may hear it
 *
 * The page opening the checkout declares its own origin in the URL; the
 * checkout posts only to that origin (`postMessage`'s `targetOrigin`), so a
 * message never reaches a window at any other origin, whatever opened it. The
 * SDK, in turn, accepts a message only from the checkout's origin, only from
 * the window it opened, and only about the session it asked for.
 */

export const MESSAGE_SOURCE = 'finfusion-checkout';
export const PROTOCOL_VERSION = 1;

/** Query parameters the SDK adds to the checkout URL. */
export const SDK_PARAM = 'ff_sdk';
export const ORIGIN_PARAM = 'ff_origin';

export type CheckoutEventType = 'ready' | 'completed' | 'canceled' | 'expired';

export interface CheckoutMessage {
  source: typeof MESSAGE_SOURCE;
  version: typeof PROTOCOL_VERSION;
  type: CheckoutEventType;
  sessionId: string;
  /** The session's status when the message was sent. */
  status: string;
  /** The payment that completed the session, when there is one. */
  paymentId: string | null;
}

const EVENT_TYPES: readonly CheckoutEventType[] = ['ready', 'completed', 'canceled', 'expired'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSessionId(v: unknown): v is string {
  return typeof v === 'string' && UUID.test(v);
}

export function checkoutMessage(type: CheckoutEventType, sessionId: string, status: string, paymentId: string | null): CheckoutMessage {
  return { source: MESSAGE_SOURCE, version: PROTOCOL_VERSION, type, sessionId, status, paymentId };
}

/** A message from the hosted checkout, in this protocol's shape — anything else is someone else's message. */
export function isCheckoutMessage(data: unknown): data is CheckoutMessage {
  if (typeof data !== 'object' || data === null) return false;
  const m = data as Record<string, unknown>;
  return (
    m.source === MESSAGE_SOURCE &&
    m.version === PROTOCOL_VERSION &&
    typeof m.type === 'string' &&
    (EVENT_TYPES as readonly string[]).includes(m.type) &&
    isSessionId(m.sessionId) &&
    typeof m.status === 'string' &&
    (m.paymentId === null || isSessionId(m.paymentId))
  );
}

/**
 * An origin — scheme, host and port, nothing else — or null. `http` only for
 * a loopback host (a merchant developing on their laptop); everything else
 * must be `https`, because a checkout result posted to a plain-http page could
 * be read by anyone on the network between it and the customer.
 */
export function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin === 'null' || url.username || url.password) return null;
  if (url.pathname !== '/' || url.search || url.hash) return null;
  if (raw.replace(/\/$/, '') !== url.origin) return null;
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.origin;
  return null;
}

/** The checkout URL the SDK opens: the session's page, told who opened it. */
export function popupUrl(checkoutUrl: string, sessionId: string, openerOrigin: string): string {
  if (!isSessionId(sessionId)) throw new Error('FinFusion: sessionId must be a checkout session id');
  const origin = normalizeOrigin(openerOrigin);
  if (!origin) throw new Error(`FinFusion: ${openerOrigin} cannot receive checkout results — use https, or http on localhost`);
  const url = new URL(`/checkout/${sessionId}`, checkoutUrl);
  url.searchParams.set(SDK_PARAM, '1');
  url.searchParams.set(ORIGIN_PARAM, origin);
  return url.toString();
}

/**
 * What the hosted checkout reads from its own URL: the origin to report to, when
 * it was opened by the SDK — or null, when it was not (or the parameters are
 * not something it will post to).
 */
export function readSdkParams(search: string): { origin: string } | null {
  const params = new URLSearchParams(search);
  if (params.get(SDK_PARAM) !== '1') return null;
  const origin = normalizeOrigin(params.get(ORIGIN_PARAM));
  return origin ? { origin } : null;
}
