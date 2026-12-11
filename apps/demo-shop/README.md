# Chai & Clay — the FinFusion demo shop

A merchant's whole FinFusion integration on its own origin, deliberately tiny
(P06 "demo shop for testing"; ADR-016): `node:http`, three static files, an
in-memory order book, no framework and no build. It is what the integration
guide tells a merchant to build, running, so the SDK and the server API are
proven the way a merchant would use them rather than the way FinFusion's own
code calls itself.

**Test mode only.** It refuses to start with anything but an `ffk_test_` key,
and every payment it takes is a FinFusion test payment.

## Run it

With the stack and the web app up (`scripts\restart-all.ps1`, `scripts\restart-web.ps1`):

```
node scripts/demo-shop-setup.mjs          # once: a sandbox business, key, webhook, button
pnpm --filter @finfusion/demo-shop start  # http://localhost:4400
```

The setup writes `apps/demo-shop/config.local.json` (git-ignored): a fresh
test-mode business "Chai & Clay" with

- a test API key with only what a storefront needs — `checkout:write`,
  `payments:read`, `refunds:write`, `disputes:read`, `settlements:read`;
- a webhook endpoint for every event at `http://127.0.0.1:4400/webhooks/finfusion`
  (a local URL, allowed only because the sandbox sets `MERCHANT_WEBHOOKS_ALLOW_LOCAL`);
- a donate button, 1.00–100.00 USD, usable only from `http://localhost:4400`
  and `http://127.0.0.1:4400`;
- the owner's email, to sign in to the web app with the sandbox password and
  see the business from the other side.

Run it again and it keeps a config that still works; `--force` makes a new
business. `DEMO_SHOP_PORT`, `DEMO_SHOP_CONFIG`, `FF_WEB_URL` and `FF_API_URL`
override the defaults.

## What it does, and where

| | The browser (`src/public/`) | The shop's server (`src/server.mjs`) | FinFusion |
|---|---|---|---|
| Cart | prices shown from `/config.json` | **prices every order itself** — a price from the browser is ignored | totals the lines again; the shop refuses to sell if the two disagree |
| Pay | `ff.checkout({ createSession })` in the click | creates the session, signed, `Idempotency-Key: order-<id>` | hosted checkout in a popup |
| Paid? | "completed" is a hint | asks FinFusion: session → payment → `succeeded`, amount, currency | — |
| Told | — | `POST /webhooks/finfusion`: `verifyWebhook` on the raw body, de-duplicated on the event id, acknowledged at once | signs and retries |
| Refund | Refund button | `ff.refunds.create`, idempotent per order and amount | refunds, then `refund.succeeded` |
| Donate | `ff.button` — the SDK renders it | — | the button's own price range and allowed origins |

Orders move `pending → paid → partially_refunded → refunded`, or `abandoned`;
a dispute shows on its order as it opens and is decided. The page lists every
webhook the server accepted.

The page loads the SDK from FinFusion (`<web>/sdk/finfusion.js`) and is served
with a CSP that lets it run scripts from itself and FinFusion only and never be
framed. English and Urdu (right to left) with a toggle, light and dark from the
system setting, a skip link, labelled quantity steppers, live regions for every
outcome, and a 375 px layout.

## Verified by

`node scripts/verify-demo-shop.mjs` (in `scripts\verify-all.ps1`) makes its own
business into a temporary config, runs its own copy of the shop on port 4410,
and walks P06's end-to-end path: an order priced by the server → paid →
`payment.succeeded` webhook → a test settlement run → partial and full refunds
→ a dispute opened and lost; refuses forged, unsigned and stale webhooks and
applies a redelivered one once; checks the button's origin rule and CORS
preflight through the web app; then in Chromium pays in the popup, cancels,
closes without paying, donates through the SDK's button, falls back to a
redirect with popups blocked, and checks Urdu RTL, a phone-width page and dark
mode.
