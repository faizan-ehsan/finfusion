import { mountButton, type DomHost } from './button.js';
import { openCheckout, reserveWindow, type Host, type ResolvedConfig } from './checkout.js';
import { normalizeOrigin } from './protocol.js';
import type { ButtonController, ButtonOptions, CheckoutOptions, CheckoutResult, FinFusionOptions } from './types.js';

/**
 * The FinFusion JS SDK, in the browser (P6.9; P06 "embeddable JS SDK in
 * `packages/sdk-js`"; M06 "checkout widget + buttons").
 *
 * ```html
 * <script src="https://pay.finfusion.example/sdk/finfusion.js"></script>
 * <script>
 *   const ff = FinFusion();
 *   // A checkout your server creates (POST /merchant-api/checkout/sessions) when
 *   // the customer clicks — call checkout() in the click handler, before any await:
 *   payButton.onclick = () =>
 *     ff.checkout({ createSession: () => myServer.createSession().then((s) => s.id) })
 *       .then((r) => { if (r.status === 'completed') confirmOnServer(r.paymentId) });
 *   // Or one that already exists: ff.checkout({ sessionId })
 *   // A pay button from the portal:
 *   ff.button({ buttonId, container: '#pay' });
 * </script>
 * ```
 *
 * Or with no code at all: `<script src=…/sdk/finfusion.js data-button="<id>" async>`
 * puts the button where the tag is.
 *
 * **A result in the browser is not proof of payment.** It tells the page what
 * the customer saw. Fulfil an order from your server — the `payment.succeeded`
 * webhook, or `GET /merchant-api/payments/:id` — never from this callback alone.
 */

export const VERSION = '0.1.0';

let defaultCheckoutUrl: string | undefined;

/** Set by the script-tag build to the origin it was loaded from. */
export function setDefaultCheckoutUrl(url: string | undefined): void {
  defaultCheckoutUrl = url;
}

export interface FinFusionInstance {
  readonly version: string;
  readonly config: Readonly<ResolvedConfig>;
  checkout(options: CheckoutOptions): Promise<CheckoutResult>;
  button(options: ButtonOptions): ButtonController;
}

export function resolveConfig(options: FinFusionOptions, fallback: string | undefined): ResolvedConfig {
  const checkoutUrl = normalizeOrigin((options.checkoutUrl ?? fallback ?? '').replace(/\/$/, ''));
  if (!checkoutUrl) {
    throw new Error('FinFusion: checkoutUrl must be FinFusion’s https origin (or http on localhost) — pass it when the SDK is not loaded from a script tag');
  }
  const apiUrl = (options.apiUrl ?? `${checkoutUrl}/api/v1`).replace(/\/$/, '');
  if (!/^https?:\/\//.test(apiUrl)) throw new Error('FinFusion: apiUrl must be an http(s) URL');
  return { checkoutUrl, apiUrl };
}

export function FinFusion(options: FinFusionOptions = {}): FinFusionInstance {
  const config = resolveConfig(options, defaultCheckoutUrl);
  const host = window as unknown as DomHost;
  return {
    version: VERSION,
    config,
    checkout: (o) => checkoutWith(host, config, o),
    button: (o) => mountButton(host, config, { locale: options.locale, ...o }),
  };
}

/**
 * A checkout for a session that exists, or for one the merchant's server is
 * about to create. In the second case the window is reserved now, synchronously
 * — this runs inside the caller's click — and pointed at the session once the
 * server answers; if the server fails, the reserved window is closed and the
 * error is the caller's.
 */
export function checkoutWith(host: Host, config: ResolvedConfig, o: CheckoutOptions): Promise<CheckoutResult> {
  if (typeof o.createSession !== 'function') return openCheckout(host, config, o);
  if (o.sessionId !== undefined) return Promise.reject(new Error('FinFusion: give sessionId or createSession, not both'));
  const reserved = o.mode === 'redirect' ? null : reserveWindow(host);
  const create = o.createSession;
  return Promise.resolve()
    .then(() => create())
    .then(
      (sessionId) => openCheckout(host, config, { ...o, sessionId }, reserved),
      (e: unknown) => {
        reserved?.close();
        throw e;
      },
    );
}

export { mountButton } from './button.js';
export { openCheckout, PopupBlockedError } from './checkout.js';
export type { Host, PopupLike, ResolvedConfig } from './checkout.js';
export * from './protocol.js';
export * from './types.js';
export type { Locale, ButtonLabel } from './i18n.js';
