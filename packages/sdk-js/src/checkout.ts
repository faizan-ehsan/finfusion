import { isCheckoutMessage, isSessionId, popupUrl } from './protocol.js';
import type { CheckoutOptions, CheckoutResult, PublicSession } from './types.js';

/**
 * The parts of `window` the SDK touches — named, so the flow can be driven in a
 * test with a stand-in, and so it is plain what the SDK does to a merchant's
 * page: it opens one window, listens for messages, and polls one property.
 */
export interface PopupLike {
  readonly closed: boolean;
  close(): void;
  focus?(): void;
  location: { href: string };
}

export interface MessageLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export interface Host {
  location: { origin: string; assign(url: string): void };
  open(url: string, target: string, features: string): PopupLike | null;
  addEventListener(type: 'message', listener: (e: MessageLike) => void): void;
  removeEventListener(type: 'message', listener: (e: MessageLike) => void): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  screenX?: number;
  screenY?: number;
  outerWidth?: number;
  outerHeight?: number;
}

export interface ResolvedConfig {
  checkoutUrl: string;
  apiUrl: string;
}

export class PopupBlockedError extends Error {
  constructor() {
    super('FinFusion: the browser blocked the checkout window. Open the checkout from a click, or use mode: "redirect".');
    this.name = 'PopupBlockedError';
  }
}

const POPUP_NAME = 'finfusion-checkout';
const POLL_MS = 500;

/** A window the size of a phone, centred over the page that opened it. */
export function popupFeatures(host: Pick<Host, 'screenX' | 'screenY' | 'outerWidth' | 'outerHeight'>): string {
  const width = 480;
  const height = 760;
  const left = Math.max(0, Math.round((host.screenX ?? 0) + ((host.outerWidth ?? width) - width) / 2));
  const top = Math.max(0, Math.round((host.screenY ?? 0) + ((host.outerHeight ?? height) - height) / 2));
  return `popup=yes,width=${width},height=${height},left=${left},top=${top}`;
}

/** Opens a blank checkout window now — inside the click that asked for it, so no blocker stops it — to be pointed at a session later. */
export function reserveWindow(host: Host): PopupLike | null {
  return host.open('about:blank', POPUP_NAME, popupFeatures(host));
}

export async function fetchSession(host: Host, cfg: ResolvedConfig, sessionId: string): Promise<PublicSession> {
  const res = await host.fetch(`${cfg.apiUrl}/checkout/sessions/${sessionId}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`FinFusion: could not read checkout session (${res.status})`);
  return (await res.json()) as PublicSession;
}

/**
 * Opens the hosted checkout for a session and resolves with how it ended.
 *
 * A popup by default: the merchant's page stays where it is, the customer pays
 * on FinFusion's own page, and the result comes back by message. If the popup
 * is closed without a message — the customer closed it, or the message was lost
 * — the session is read from the public API, so a payment that did complete is
 * never reported as abandoned.
 */
export function openCheckout(host: Host, cfg: ResolvedConfig, opts: CheckoutOptions, reserved?: PopupLike | null): Promise<CheckoutResult> {
  const sessionId = opts.sessionId;
  if (!isSessionId(sessionId)) {
    reserved?.close();
    return Promise.reject(new Error('FinFusion: sessionId must be a checkout session id'));
  }
  const redirectTo = new URL(`/checkout/${sessionId}`, cfg.checkoutUrl).toString();
  const redirect = (): Promise<CheckoutResult> => {
    host.location.assign(redirectTo);
    return Promise.resolve({ status: 'redirected', sessionId, paymentId: null });
  };
  if (opts.mode === 'redirect') {
    reserved?.close();
    return redirect();
  }

  const url = popupUrl(cfg.checkoutUrl, sessionId, host.location.origin);
  let popup: PopupLike | null = reserved ?? null;
  if (popup) {
    try {
      popup.location.href = url;
    } catch {
      // A window that can no longer be pointed anywhere is no use; and a new one
      // opened now, after a network round trip, would be blocked — so redirect.
      popup.close();
      popup = null;
    }
  } else {
    popup = host.open(url, POPUP_NAME, popupFeatures(host));
  }
  if (!popup || popup.closed) {
    if (opts.fallback === 'none') return Promise.reject(new PopupBlockedError());
    return redirect();
  }
  popup.focus?.();
  const win = popup;
  const checkoutOrigin = new URL(cfg.checkoutUrl).origin;

  return new Promise<CheckoutResult>((resolve) => {
    let settled = false;
    let checking = false;

    const finish = (result: CheckoutResult) => {
      if (settled) return;
      settled = true;
      host.removeEventListener('message', onMessage);
      host.clearInterval(timer);
      if (!win.closed) win.close();
      if (result.status === 'completed') opts.onComplete?.(result);
      else if (result.status === 'canceled') opts.onCancel?.(result);
      else opts.onClose?.(result);
      resolve(result);
    };

    const onMessage = (e: MessageLike) => {
      // Only FinFusion's checkout, only the window this call opened, only this session.
      if (e.origin !== checkoutOrigin || e.source !== win || !isCheckoutMessage(e.data) || e.data.sessionId !== sessionId) return;
      const m = e.data;
      if (m.type === 'ready') opts.onReady?.(sessionId);
      else if (m.type === 'completed') finish({ status: 'completed', sessionId, paymentId: m.paymentId });
      else if (m.type === 'canceled') finish({ status: 'canceled', sessionId, paymentId: null });
      else finish({ status: 'expired', sessionId, paymentId: null });
    };

    const settleClosed = async () => {
      checking = true;
      try {
        const s = await fetchSession(host, cfg, sessionId);
        if (s.status === 'completed') finish({ status: 'completed', sessionId, paymentId: s.attempt?.id ?? null });
        else if (s.status === 'expired') finish({ status: 'expired', sessionId, paymentId: null });
        else finish({ status: 'closed', sessionId, paymentId: null });
      } catch {
        finish({ status: 'closed', sessionId, paymentId: null });
      }
    };

    host.addEventListener('message', onMessage);
    const timer = host.setInterval(() => {
      if (!settled && !checking && win.closed) void settleClosed();
    }, POLL_MS);
  });
}
