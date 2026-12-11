# @finfusion/sdk-js

The FinFusion JS SDK (P6.9; P06 "embeddable JS SDK in `packages/sdk-js`"; M06
"checkout widget + buttons"). Two halves, which never mix:

| Entry | Runs in | Holds | Does |
|---|---|---|---|
| `finfusion.js` (script tag) / `@finfusion/sdk-js` | the customer's browser | nothing secret | opens the hosted checkout in a popup, renders pay buttons |
| `@finfusion/sdk-js/server` | the merchant's server (Node ≥ 18) | the API key secret, the webhook secret | signs server API requests, verifies webhooks |
| `@finfusion/sdk-js/protocol` | both, and FinFusion's checkout page | — | the popup's message format, shared so the two sides cannot drift |

A result in the browser is **not proof of payment**. It tells the page what the
customer saw. Fulfil an order from the server: the `payment.succeeded` webhook,
or `GET /merchant-api/payments/:id`.

`apps/demo-shop` is a complete integration using all three; read it alongside
this file.

## In the browser

FinFusion's web app serves the bundle at `/sdk/finfusion.js` (copied there by
`scripts/copy-sdk.mjs` on every web build; 16 KB minified, with a source map).
Loaded from there, it knows FinFusion's origin without being told.

```html
<script src="https://pay.finfusion.example/sdk/finfusion.js"></script>
<script>
  const ff = FinFusion();

  // A checkout your server creates when the customer clicks. Call checkout()
  // straight from the click handler, before any await.
  payButton.addEventListener('click', () => {
    ff.checkout({
      createSession: () => fetch('/my/orders', { method: 'POST' }).then((r) => r.json()).then((o) => o.sessionId),
    }).then((result) => {
      if (result.status === 'completed') confirmOnMyServer(result.paymentId);
    });
  });

  // A pay button made in the portal (Checkout → Payment buttons):
  ff.button({ buttonId: '…', container: '#donate' });
</script>
```

Or with no code: `<script src=".../sdk/finfusion.js" data-button="<id>" async></script>`
renders the button where the tag is (`data-amount`, `data-locale` optional) —
the snippet the portal's "embed" field gives a merchant.

### `ff.checkout(options)` → `Promise<CheckoutResult>`

| Option | |
|---|---|
| `sessionId` | a session that already exists, **or** |
| `createSession` | `() => Promise<string>`: asks your server for one when the customer clicks |
| `mode` | `'popup'` (default) or `'redirect'` |
| `fallback` | `'redirect'` (default) or `'none'`: what to do when the browser blocks the popup |
| `onReady`, `onComplete`, `onCancel`, `onClose` | callbacks, as well as the promise |

Resolves with `{ status, sessionId, paymentId }`, `status` one of `completed`,
`canceled`, `expired`, `closed` (the window was shut without a word), or
`redirected` (the tab is on its way to the checkout).

**Why `createSession`.** Browsers allow a new window only inside the click that
asked for it. A page that first awaits its own server and *then* opens the
checkout is blocked in Safari, and in other browsers once the server is slow.
With `createSession` the SDK opens a blank window synchronously, inside the
click, and points it at the session when your server answers; if your server
fails, the window is closed and the error is yours. The pay button does the
same internally.

**When there is no popup.** If the window cannot be opened, the SDK sends the
whole tab to `https://…/checkout/<id>` instead, and the customer comes back to
the session's `successUrl`. Pass `fallback: 'none'` to get a
`PopupBlockedError` instead.

**When the popup is closed without a message** — the customer shut it, or a
message was lost — the SDK asks the public API how the session ended, so a
payment that did complete is never reported as abandoned.

### `ff.button(options)` → `{ element, ready, destroy() }`

Renders a real `<button>` inside a shadow root: the merchant's CSS cannot
restyle it into something misleading, and its CSS cannot leak out. For a button
whose amount the customer chooses it adds a labelled amount field with the
range as a hint, checks the range before anything opens (the server checks it
again), and shows errors in a `role="alert"`. A test-mode button wears a badge.
Outcomes are announced in a polite live region, raised as callbacks, and
dispatched as DOM events (`finfusion:completed`, `finfusion:canceled`, …) that
bubble out of the shadow root.

It speaks the page's language: `locale: 'ur'`, or an `<html lang="ur">` page,
renders in Urdu, right to left. 44 px targets, visible keyboard focus, AA
contrast, `prefers-reduced-motion` and forced colours respected.

The button's configuration comes from `GET /api/v1/checkout/buttons/:id`, which
answers only to the origins the merchant listed on the button (anything else
reads as "not found"); a click opens a session through
`POST /api/v1/checkout/buttons/:id/sessions` at the button's price, or the
customer's amount within its range.

### The popup protocol

The SDK opens `<checkout>/checkout/<session>?ff_sdk=1&ff_origin=<the page's origin>`.
The checkout page posts to `window.opener`, **at that origin only**:

```json
{ "source": "finfusion-checkout", "version": 1, "type": "ready|completed|canceled|expired",
  "sessionId": "…", "status": "…", "paymentId": "… or null" }
```

The SDK accepts a message only if it comes from FinFusion's checkout origin,
from the window it opened, about the session it opened. A message carries
nothing the public session view does not already show, so it is safe whoever
declared the origin; `ff_origin` must be `https:`, or `http:` on
`localhost`/`127.0.0.1`/`[::1]`. Signing in from the popup keeps the query, so
the popup can still report back afterwards.

## On the server

```js
import { createServerClient, verifyWebhook } from '@finfusion/sdk-js/server';

const ff = createServerClient({ keyId: process.env.FF_KEY_ID, secret: process.env.FF_KEY_SECRET, apiUrl: 'https://api.finfusion.example/api/v1' });

const session = await ff.checkoutSessions.create(
  { asset: 'USD', lineItems: [{ name: 'Chai', quantity: 2, unitAmount: '6.50' }], orderReference: 'ord_42' },
  { idempotencyKey: 'order-ord_42' }, // one session per order, however often this is retried
);
const payment = await ff.payments.retrieve(session.paymentId);
await ff.refunds.create({ paymentId: payment.id, amount: '5.00' });
await ff.request('GET', 'merchant-api/settlements'); // anything else on the server API
```

Every request is signed — `x-ff-key`, `x-ff-timestamp`, `x-ff-nonce`,
`x-ff-signature: v1=<hex HMAC-SHA256 of "<ts>.<nonce>.<METHOD>.<path with query>.<sha256 of the body>">` —
and every POST carries an `Idempotency-Key` (yours, or a fresh UUID). A refusal
throws `FinFusionApiError` with the platform's `status`, `code`, `message` and
`details`.

```js
app.post('/webhooks/finfusion', express.raw({ type: '*/*' }), (req, res) => {
  let event;
  try {
    event = verifyWebhook(req.body, req.headers, process.env.FF_WEBHOOK_SECRET);
  } catch {
    return res.sendStatus(400);
  }
  res.sendStatus(200); // acknowledge first; de-duplicate on event.id (also X-FF-Event-Id)
  handle(event);
});
```

`verifyWebhook` reads `X-FF-Signature: t=<ts>, v1=<hex>` (doc 12 §7; a
signature without `t=` falls back to `X-FF-Timestamp`), checks any `v1=` value
against HMAC-SHA256(secret, `<ts>.<raw body>`) in constant time, refuses a
timestamp more than 300 s from this server's clock, and returns the parsed
event. Pass the **raw** body; a re-serialised one will not verify. During a
secret rotation pass both secrets: `verifyWebhook(raw, headers, [newSecret, oldSecret])`.

## Develop

```
pnpm --filter @finfusion/sdk-js build       # tsc → dist/, esbuild → dist/finfusion.js
pnpm --filter @finfusion/sdk-js test        # vitest, with coverage thresholds
pnpm --filter @finfusion/sdk-js typecheck
```

The tests reproduce the request and webhook signatures against fixed vectors
computed from the published formulas, not from this code, so a change in how
the SDK signs fails here rather than in a merchant's integration. The browser
flow is driven through a stand-in `window`; the real thing — popups, the shadow
root, the redirect fallback, Urdu — is exercised in Chromium by
`node scripts/verify-demo-shop.mjs`.
