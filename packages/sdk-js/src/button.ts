import { amountProblem, parseDecimal } from './amount.js';
import { openCheckout, reserveWindow, type Host, type ResolvedConfig } from './checkout.js';
import { directionOf, pickLocale, translate, type Locale, type MessageKey } from './i18n.js';
import type { ButtonController, ButtonOptions, CheckoutResult, PublicButton, PublicSession } from './types.js';

export interface DomHost extends Host {
  document: Document;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A pay button (P6.9; M06 "PaymentButton"; P06 "payment buttons").
 *
 * It renders inside a **shadow root**, so a merchant's stylesheet cannot
 * restyle it into something misleading and its styles cannot leak onto the
 * merchant's page. Everything it shows from the server is set as text, never
 * as markup. The amount is the button's own — or, for a button whose amount the
 * customer chooses, what they type inside the button's range; the server
 * decides what is charged either way.
 *
 * Accessible as a plain button: a real `<button>`, a visible label for the
 * amount field, the range and any error tied to it by `aria-describedby`, the
 * outcome announced in a polite live region, a 44 px target at the default
 * size, a focus ring that shows on keyboard focus, colours at WCAG AA, and no
 * motion for anyone who asked for less. It speaks Urdu right to left on an
 * Urdu page.
 */
export function mountButton(host: DomHost, cfg: ResolvedConfig, opts: ButtonOptions): ButtonController {
  const doc = host.document;
  const container = typeof opts.container === 'string' ? doc.querySelector(opts.container) : opts.container;
  if (!container) throw new Error(`FinFusion: no element matches ${typeof opts.container === 'string' ? opts.container : 'the container given'}`);
  if (!UUID.test(opts.buttonId)) throw new Error('FinFusion: buttonId must be a pay button id');

  const locale: Locale = pickLocale(opts.locale, doc.documentElement.lang);
  const t = (key: MessageKey, vars?: Record<string, string>) => translate(locale, key, vars);

  const element = doc.createElement('div');
  element.className = 'finfusion-button';
  container.appendChild(element);
  const root = element.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${STYLES}</style><div class="ff" part="root"></div>`;
  const wrap = root.querySelector('.ff') as HTMLDivElement;
  wrap.dir = directionOf(locale);
  wrap.lang = locale;

  let destroyed = false;
  const placeholder = button(doc, 'brand rect medium', t('label.pay'));
  placeholder.disabled = true;
  placeholder.setAttribute('aria-busy', 'true');
  wrap.appendChild(placeholder);

  const ready = loadConfig(host, cfg, opts.buttonId).then(
    (config) => {
      if (destroyed) return config;
      wrap.textContent = '';
      render(config);
      return config;
    },
    (e: unknown) => {
      console.error('FinFusion: pay button unavailable —', e instanceof Error ? e.message : e);
      if (destroyed) return null;
      wrap.textContent = '';
      const off = button(doc, 'brand rect medium', t('unavailable'));
      off.disabled = true;
      wrap.appendChild(off);
      return null;
    },
  );

  function render(config: PublicButton) {
    const style = config.style ?? {};
    const classes = [style.color ?? 'brand', style.shape ?? 'rect', style.size ?? 'medium'].join(' ');
    const ranged = config.amount === null;
    const describedBy: string[] = [];

    let input: HTMLInputElement | null = null;
    if (ranged) {
      const label = doc.createElement('label');
      label.htmlFor = 'ff-amount';
      label.textContent = t('amount', { asset: config.asset });
      input = doc.createElement('input');
      input.id = 'ff-amount';
      input.inputMode = 'decimal';
      input.autocomplete = 'off';
      input.dir = 'ltr';
      if (opts.amount) input.value = opts.amount;
      const hintText = rangeHint(t, config);
      if (hintText) {
        const hint = doc.createElement('p');
        hint.id = 'ff-hint';
        hint.className = 'hint';
        hint.textContent = hintText;
        describedBy.push('ff-hint');
        wrap.append(label, input, hint);
      } else {
        wrap.append(label, input);
      }
    }

    const label = t(`label.${config.label}` as MessageKey);
    const btn = button(doc, classes, label);
    if (!ranged && config.amount) {
      const amount = doc.createElement('bdi');
      amount.dir = 'ltr';
      amount.className = 'amount';
      amount.textContent = `${config.amount} ${config.asset}`;
      btn.append(amount);
    }
    if (!config.active) btn.disabled = true;
    wrap.append(btn);

    if (config.mode === 'test') {
      const badge = doc.createElement('p');
      badge.id = 'ff-test';
      badge.className = 'badge';
      badge.textContent = t('test');
      describedBy.push('ff-test');
      wrap.append(badge);
    }

    const error = doc.createElement('p');
    error.id = 'ff-error';
    error.className = 'error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const status = doc.createElement('p');
    status.className = 'status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    wrap.append(error, status);

    if (describedBy.length) btn.setAttribute('aria-describedby', describedBy.join(' '));
    if (input && describedBy.includes('ff-hint')) input.setAttribute('aria-describedby', 'ff-hint');

    const showError = (message: string | null) => {
      error.textContent = message ?? '';
      error.hidden = message === null;
      if (input) {
        input.setAttribute('aria-invalid', message === null ? 'false' : 'true');
        input.setAttribute('aria-describedby', [message === null ? '' : 'ff-error', describedBy.includes('ff-hint') ? 'ff-hint' : ''].filter(Boolean).join(' '));
      }
    };

    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      showError(null);
      status.textContent = '';
      let amount: string | undefined;
      if (ranged && input) {
        const problem = amountProblem(input.value, config.minAmount, config.maxAmount);
        if (problem) {
          showError(
            problem === 'invalid'
              ? t('invalidAmount')
              : problem === 'below_min'
                ? t('belowMin', { min: config.minAmount ?? '', asset: config.asset })
                : t('aboveMax', { max: config.maxAmount ?? '', asset: config.asset }),
          );
          input.focus();
          return;
        }
        amount = parseDecimal(input.value) ?? undefined;
      }

      // The window opens inside the click, before any network round trip, so no
      // popup blocker can stop it; it is pointed at the session once there is one.
      const reserved = reserveWindow(host);
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      status.textContent = t('opening');

      void startSession(host, cfg, config.id, amount)
        .then((session) =>
          openCheckout(host, cfg, { ...opts, sessionId: session.id, onComplete: undefined, onCancel: undefined, onClose: undefined }, reserved),
        )
        .then((result) => {
          status.textContent = t(result.status === 'completed' ? 'completed' : result.status === 'canceled' ? 'canceled' : result.status === 'expired' ? 'expired' : 'closed');
          if (result.status === 'redirected') status.textContent = t('opening');
          notify(element, opts, result);
        })
        .catch((e: unknown) => {
          reserved?.close();
          status.textContent = '';
          showError(e instanceof Error && e.message && !e.message.startsWith('FinFusion:') ? e.message : t('failed'));
        })
        .finally(() => {
          btn.disabled = !config.active;
          btn.removeAttribute('aria-busy');
        });
    });
  }

  return {
    element,
    ready,
    destroy() {
      destroyed = true;
      element.remove();
    },
  };
}

function button(doc: Document, classes: string, label: string): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = `btn ${classes}`;
  b.part.add('button');
  b.innerHTML = MARK;
  const text = doc.createElement('span');
  text.textContent = label;
  b.append(text);
  return b;
}

function rangeHint(t: (k: MessageKey, v?: Record<string, string>) => string, c: PublicButton): string | null {
  const min = c.minAmount ? `${c.minAmount} ${c.asset}` : null;
  const max = c.maxAmount ? `${c.maxAmount} ${c.asset}` : null;
  if (min && max) return t('between', { min, max });
  if (min) return t('atLeast', { min });
  if (max) return t('upTo', { max });
  return null;
}

/** Tells the page: the callbacks it passed, and a DOM event any script — or none — can listen for. */
function notify(element: HTMLElement, opts: ButtonOptions, result: CheckoutResult) {
  if (result.status === 'completed') opts.onComplete?.(result);
  else if (result.status === 'canceled') opts.onCancel?.(result);
  else if (result.status !== 'redirected') opts.onClose?.(result);
  element.dispatchEvent(new CustomEvent(`finfusion:${result.status}`, { detail: result, bubbles: true, composed: true }));
}

async function loadConfig(host: Host, cfg: ResolvedConfig, buttonId: string): Promise<PublicButton> {
  const res = await host.fetch(`${cfg.apiUrl}/checkout/buttons/${buttonId}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`button ${buttonId} answered ${res.status}`);
  return (await res.json()) as PublicButton;
}

async function startSession(host: Host, cfg: ResolvedConfig, buttonId: string, amount: string | undefined): Promise<PublicSession> {
  const res = await host.fetch(`${cfg.apiUrl}/checkout/buttons/${buttonId}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(amount === undefined ? {} : { amount }),
  });
  const body = (await res.json().catch(() => null)) as (PublicSession & { error?: { message?: string } }) | null;
  if (!res.ok || !body) {
    // The server's own words: "The smallest amount here is 5.00 USD".
    throw new Error(body?.error?.message ?? `FinFusion: could not start a checkout (${res.status})`);
  }
  return body;
}

/** The FinFusion mark: a rounded square with an F, decorative only. */
const MARK =
  '<svg class="mark" aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18"><rect x="1" y="1" width="22" height="22" rx="6" fill="currentColor" opacity=".18"/><path d="M8 6h9v2.6h-6.2v2.3h5.4v2.6h-5.4V18H8z" fill="currentColor"/></svg>';

/*
 * Colours checked against WCAG 2.1 AA: white on #0B57D0 is 6.2:1, on #1D4ED8
 * 6.7:1, on #111827 17:1; #111827 on white 17:1. The text around the button
 * inherits the merchant's own colour, so it matches their page in light or
 * dark; the error red can be overridden with --ff-error for a dark page.
 */
const STYLES = `
:host { display: inline-block; font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Naskh Arabic", "Noto Nastaliq Urdu", sans-serif; }
.ff { display: flex; flex-direction: column; align-items: stretch; gap: 6px; max-width: 360px; font-size: 14px; line-height: 1.4; }
label { font-weight: 600; }
input { min-height: 44px; padding: 0 12px; border: 1px solid #6B7280; border-radius: 8px; font: inherit; font-size: 16px; color: #111827; background: #fff; }
input:focus-visible { outline: 3px solid #2563EB; outline-offset: 1px; }
input[aria-invalid="true"] { border-color: var(--ff-error, #B91C1C); }
.hint { margin: 0; opacity: .85; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 1px solid transparent; font: inherit; font-weight: 600; cursor: pointer; transition: filter .15s ease, transform .05s ease; }
.btn:hover:not([disabled]) { filter: brightness(1.1); }
.btn:active:not([disabled]) { transform: translateY(1px); }
.btn:focus-visible { outline: 3px solid #2563EB; outline-offset: 2px; }
.btn[disabled] { cursor: not-allowed; opacity: .6; }
.btn .amount { font-weight: 700; opacity: .95; }
.btn .amount::before { content: "·"; margin-inline-end: 8px; }
.small { min-height: 36px; padding: 0 14px; font-size: 14px; }
.medium { min-height: 44px; padding: 0 18px; font-size: 15px; }
.large { min-height: 52px; padding: 0 22px; font-size: 17px; }
.rect { border-radius: 8px; }
.pill { border-radius: 999px; }
.brand { background: #0B57D0; color: #fff; }
.blue { background: #1D4ED8; color: #fff; }
.black { background: #111827; color: #fff; }
.white { background: #fff; color: #111827; border-color: #6B7280; }
.white:hover:not([disabled]) { filter: none; background: #F3F4F6; }
.mark { flex: none; }
.badge { margin: 0; align-self: flex-start; padding: 2px 8px; border-radius: 999px; background: #FEF3C7; color: #78350F; font-size: 12px; font-weight: 600; }
.error { margin: 0; color: var(--ff-error, #B91C1C); font-weight: 600; }
.status { margin: 0; min-height: 1em; }
@media (prefers-reduced-motion: reduce) { .btn { transition: none; } .btn:active:not([disabled]) { transform: none; } }
@media (forced-colors: active) { .btn { border-color: ButtonText; } }
`;
