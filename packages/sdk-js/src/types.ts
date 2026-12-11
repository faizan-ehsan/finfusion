import type { ButtonLabel, Locale } from './i18n.js';

/** How a checkout ended, from the page that opened it. */
export type CheckoutOutcome = 'completed' | 'canceled' | 'expired' | 'closed' | 'redirected';

export interface CheckoutResult {
  status: CheckoutOutcome;
  sessionId: string;
  /** The payment, when the checkout completed. Confirm it from your server before fulfilling. */
  paymentId: string | null;
}

export interface CheckoutCallbacks {
  /** The checkout window has loaded the session. */
  onReady?: (sessionId: string) => void;
  onComplete?: (result: CheckoutResult) => void;
  onCancel?: (result: CheckoutResult) => void;
  /** Closed without paying, or expired. */
  onClose?: (result: CheckoutResult) => void;
}

export interface CheckoutOptions extends CheckoutCallbacks {
  /** From your server: `POST /merchant-api/checkout/sessions` answers with it. Give this or `createSession`. */
  sessionId?: string;
  /**
   * Asks your server for the session when the customer clicks, and answers its
   * id. Call `checkout` straight from the click handler, before any `await`:
   * the SDK opens the checkout window at once — inside the click, where no
   * popup blocker stops it — and points it at the session when this resolves.
   * Opening a window after a network round trip is what browsers block.
   */
  createSession?: () => Promise<string>;
  /**
   * `popup` (default) keeps your page where it is; `redirect` sends the whole
   * tab to the checkout and back to the session's `successUrl`. A blocked popup
   * falls back to a redirect unless `fallback: 'none'`.
   */
  mode?: 'popup' | 'redirect';
  fallback?: 'redirect' | 'none';
}

export interface ButtonOptions extends CheckoutCallbacks {
  /** The pay button's id, from the portal (Checkout → Payment buttons). */
  buttonId: string;
  /** Where to put it: an element, or a CSS selector. */
  container: Element | string;
  /** Pre-fill the amount on a button whose amount the customer chooses. */
  amount?: string;
  locale?: Locale;
}

export interface ButtonController {
  /** The host element the button lives in. */
  readonly element: HTMLElement;
  /** Resolves once the button has loaded its configuration and rendered. */
  readonly ready: Promise<PublicButton | null>;
  destroy(): void;
}

/** `GET /checkout/buttons/:id` — the public configuration a button renders from. */
export interface PublicButton {
  id: string;
  mode: 'test' | 'live';
  label: ButtonLabel;
  name: string;
  description: string | null;
  asset: string;
  amount: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  style: { color?: 'brand' | 'black' | 'white' | 'blue'; shape?: 'rect' | 'pill'; size?: 'small' | 'medium' | 'large' };
  active: boolean;
  merchant: { name: string; logoUrl: string | null; accentColor: string | null; verified: boolean };
}

/** The part of a checkout session's public view the SDK reads. */
export interface PublicSession {
  id: string;
  status: 'open' | 'processing' | 'requires_action' | 'completed' | 'expired' | 'canceled';
  url?: string;
  attempt: { id: string; status: string } | null;
}

export interface FinFusionOptions {
  /** Where FinFusion's hosted pages live. Defaults to the origin this script was loaded from. */
  checkoutUrl?: string;
  /** The public API. Defaults to `<checkoutUrl>/api/v1`. */
  apiUrl?: string;
  locale?: Locale;
}
