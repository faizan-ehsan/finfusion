# Accepting payments with FinFusion — the merchant integration guide

Everything a business needs to take its first payment, and everything after
it: refunds, saved methods, invoices, subscriptions, getting paid, and
disputes. It is written for the developer wiring a shop to FinFusion; the
business owner's side of each step is a screen in the merchant portal (`/m`),
named where it matters.

The guide describes the code in this repository, not an aspiration. Where it
and the code disagree, the code is right and this file is a bug. The two
companion documents are **[webhook-signing.md](webhook-signing.md)** (how a
webhook proves it came from FinFusion) and the SDK's
**[README](../../packages/sdk-js/README.md)**; a complete working shop is
`apps/demo-shop`, walked end to end by `scripts/verify-demo-shop.mjs`.

| | Local sandbox |
|---|---|
| API (portal and server API) | `http://localhost:8080/api/v1` |
| Hosted checkout, portal, SDK | `http://localhost:3000` — `/checkout/<id>`, `/m`, `/sdk/finfusion.js` |
| Interactive reference | `http://localhost:8080/api/v1/docs` (OpenAPI) and the portal's **Developers → API & SDK docs** |

---

## 1. The shape of an integration

```
customer's browser ──(1) click "Pay"──▶ your server ──(2) POST /merchant-api/checkout/sessions──▶ FinFusion
        ▲                                     │                                                    │
        │◀──────── (3) session id ────────────┘                                                    │
        │──(4) FinFusion.checkout() opens the hosted checkout (popup or redirect) ───────────────▶│
        │                                                       (5) wallet or card, 3-D Secure     │
        │◀────── (6) "completed" (what the customer saw — not proof) ──────────────────────────────│
your server ◀──────────── (7) payment.succeeded webhook, signed ────────────────────────────────────│
your server ──(8) fulfil the order; later: refund, read settlements, answer disputes ─────────────▶│
```

Two rules the rest of this guide keeps returning to:

1. **The browser is never proof of payment.** Fulfil from the
   `payment.succeeded` webhook, or by reading `GET /merchant-api/payments/:id`
   from your server.
2. **Every secret stays on your server.** The browser half of the SDK holds
   nothing secret; the API key secret and the webhook secret never leave your
   backend.

## 2. Register the business

1. Sign in to FinFusion and open **/m** → *Register a business*. You are its
   owner, and it starts in **test mode** at once — no verification needed to
   build against the sandbox.
2. **Going live needs business verification (KYB):** business details, the
   beneficial owners and directors, and three documents (certificate of
   incorporation, UBO declaration, a director's ID). Submit, and a reviewer
   decides. A refusal names every missing item; a decision arrives as a
   notification. Until then every live call answers `kyb_required` or
   `live_not_enabled`.
3. Invite your team (**Settings → Team**). Seven roles — owner, admin,
   developer, finance, support, cashier, viewer — decide who may issue keys,
   refund, read money, or only run the till. The portal hides what a role
   cannot use; every route checks again on the server.

## 3. API keys

**Developers → API keys → New key.**

- A key is **test** or **live**, and its mode decides which data every call
  sees. There is no `?mode=` on the server API; the key is the mode, and each
  response says which in `X-FF-Mode`.
- **The secret is shown once**, in the response that makes the key. Store it
  in your secret manager. A key's id (`ffk_test_…`, `ffk_live_…`) is public.
- **Permissions** are per key, least privilege first. Presets: `full`,
  `checkout` (a storefront that starts checkouts and reads their outcome:
  `checkout:write`, `payments:read`), `read_only`. The full list:
  `checkout:write`, `payments:read`, `payments:write`, `refunds:write`,
  `customers:read`, `customers:write`, `invoices:read`, `invoices:write`,
  `subscriptions:read`, `subscriptions:write`, `settlements:read`,
  `disputes:read`. A call outside a key's permissions is a `403` naming the
  missing one (`details: [{ field: 'permissions', issue: 'missing:refunds:write' }]`).
- **IP allowlist** — optional, per key; a call from anywhere else is `403
  ip_not_allowed`.
- **Rotation** keeps the old secret working for a grace period you choose
  (`graceHours`), so you can deploy the new one first; `compromised: true`
  stops the old one at once. **Revocation** is immediate.
- A **live** key needs a verified business and a fresh step-up (you confirm it
  is you) to issue.
- 600 requests a minute per key.

## 4. Calling the server API

Base: `/api/v1/merchant-api/…`. Every request is **signed with HMAC-SHA256**:

```
X-FF-Key:        ffk_test_…                       the key id
X-FF-Timestamp:  1790622818                       unix seconds
X-FF-Nonce:      8f3c0d6e2b9a4f11                 16–64 of [A-Za-z0-9_-], new for every request
X-FF-Signature:  v1=<lowercase hex>               HMAC-SHA256(secret, string-to-sign)

string-to-sign = <timestamp>.<nonce>.<METHOD>.<path with query>.<sha256 hex of the raw body>
e.g.             1790622818.8f3c0d6e2b9a4f11.POST./api/v1/merchant-api/refunds.e3b0c442…
```

- The timestamp must be within **five minutes** of FinFusion's clock (`stale`).
- A nonce is accepted **once** per key inside that window (`replayed`), which is
  what stops a captured request being sent again.
- The path is the one you send, **query included**, so `?limit=10` cannot be
  turned into `?limit=100`. The body is signed by its hash, so an amount
  cannot be changed.
- Several `v1=` values may be sent, comma-separated — sign with both secrets
  while you rotate.

The server half of the SDK does all of it:

```js
import { createServerClient } from '@finfusion/sdk-js/server';

const ff = createServerClient({
  keyId: process.env.FF_KEY_ID,
  secret: process.env.FF_KEY_SECRET,
  apiUrl: 'http://localhost:8080/api/v1',
});
```

A signing failure says what is wrong in words — `missing_signature`,
`malformed_timestamp`, `malformed_nonce`, `stale`, `bad_signature`, `replayed`,
`unknown_key`, `revoked`, `expired` (rotated past its grace) — so a broken
integration can be fixed from the error alone.

### Idempotency

**Every POST needs an `Idempotency-Key`** (8–255 of letters, digits, `. _ : -`).
A retry with the same key and body returns the first answer — success or
refusal — instead of doing the work twice; the same key with a different body
is `409 idempotency_conflict`, and one still running is `409 conflict` (retry
shortly). Answers are kept 24 hours. Use your own order id in the key
(`order-ord_42`), so "one checkout per order" holds however often your code
retries.

### Errors, lists, money

- Errors: `{ "error": { "code", "message", "details": [{ "field", "issue" }] } }`
  with the HTTP status. `code` is stable; `message` is for people.
- Lists: `{ "data": [...], "meta": { "nextCursor", "hasMore" } }`, newest
  first. Pass `?limit=` (max 100) and `?cursor=<nextCursor>`.
- **Money is a decimal string in major units** — `"25.00"`, never a float and
  never minor units — with the currency (`asset`) beside it. Send amounts the
  same way; more decimals than the currency has is a validation error.
- Times are ISO-8601 UTC.

## 5. Take a payment

### Hosted checkout (recommended)

Create a session on your server when the customer clicks *Pay*:

```js
const session = await ff.checkoutSessions.create(
  {
    asset: 'USD',
    lineItems: [{ name: 'Chai', quantity: 2, unitAmount: '6.50' }], // or: amount: '13.00'
    orderReference: 'ord_42',              // yours; shown on the order and in webhooks
    successUrl: 'https://shop.example/thanks',   // `session_id` is appended
    cancelUrl: 'https://shop.example/cart',
    allowedMethods: ['wallet', 'card'],    // default: your checkout settings
    savePaymentMethod: false,              // true: ask to keep the method for later charges
    customerEmail: 'ayesha@example.com',   // or customerId
    metadata: { cart: 'c_19' },            // up to 20 string pairs
    expiresInMinutes: 60,                  // 5–1440
  },
  { idempotencyKey: 'order-ord_42' },
);
```

Then open it in the browser with the SDK — called straight from the click
handler, before any `await`, so the popup is allowed:

```html
<script src="http://localhost:3000/sdk/finfusion.js"></script>
<script>
  const ff = FinFusion();
  payButton.addEventListener('click', () => {
    ff.checkout({ createSession: () => fetch('/orders', { method: 'POST' }).then((r) => r.json()).then((o) => o.sessionId) })
      .then((result) => { if (result.status === 'completed') showThanks(); });
  });
</script>
```

The customer pays with their **FinFusion wallet** or a **FinFusion card**
(3-D Secure when the card asks for it), on a page with your name, logo, colour
and message (**Checkout → Settings**). The popup reports `completed`,
`canceled`, `expired` or `closed`; a blocked popup falls back to a redirect.
Without the SDK, send the customer to the session's `url`.

The smallest charge is **0.50** in any currency.

### No-code options

- **Payment links and static QR codes** (**Checkout → Payment links**): a
  fixed amount, or a range the customer chooses within. A static QR is a link
  for the counter.
- **Pay buttons** (**Checkout → Payment buttons**): made in the portal, used
  only from the origins you list —
  `<script src=".../sdk/finfusion.js" data-button="<id>" async></script>`.
- **Point of sale** (**Point of sale**): the till makes a 15-minute QR for one
  amount; the customer scans it with the FinFusion app. In test mode the till
  can simulate a contactless tap. A cashier can run the till and call a sale
  off, and nothing else.

### Confirm it

Fulfil when the **`payment.succeeded`** webhook arrives (§9), or read the
payment from your server:

```js
const payment = await ff.payments.retrieve(paymentId);
// { id, status: 'succeeded', method, asset, amount, fee, reserve, net, refunded, refundable, orderReference, … }
```

## 6. Refunds

```js
await ff.refunds.create({ paymentId: payment.id, amount: '5.00', reason: 'Damaged in transit' },
                        { idempotencyKey: 'refund-ord_42-1' });
```

Full (omit `amount`) or partial, as many as you like up to what was paid. A
refund gives back that share of FinFusion's fee and of the payment's reserve,
and draws the rest from that payment's money still pending settlement, then
from your settled balance; it is refused with `insufficient_balance` if the
business cannot cover it. A disputed payment
cannot be refunded (`payment_disputed`): the dispute decides. Each refund ends
`refund.succeeded` or `refund.failed`; a card refund the network turns away is
put back exactly as it was (`card_refund_refused`). A **live** refund from the
portal asks the person for a step-up.

## 7. Customers and saved methods

A checkout with `savePaymentMethod: true` asks the customer to let you charge
the method later; their yes is a **mandate** (`mandate.created`). Charge it
from your server:

```js
await ff.request('POST', 'merchant-api/payments/charge',
  { mandateId, amount: '9.99', description: 'Top-up', orderReference: 'ord_77' },
  { idempotencyKey: 'charge-ord_77' });
```

The customer can stop a mandate at any time from their FinFusion app
(*Saved with businesses*); you see `mandate.revoked`, and charging it answers
`mandate_revoked`. Treat that as "ask them to pay again", never as an error to
retry.

## 8. Invoices and subscriptions

**Invoices** — `POST /merchant-api/invoices` with the customer and `items`
(`description`, `quantity`, `unitAmount`, `taxRate` per line — exact decimals,
fractional quantities priced to the cent), and `send: true` or `…/:id/send`
later. The
customer gets a hosted invoice (`/invoice/<token>`) and can pay all or part;
payments made another way are recorded with `…/:id/payments`; reminders go out
on your schedule and by hand (`…/:id/remind`, at most every 10 minutes);
`…/:id/pdf` is the PDF. Events: `invoice.sent`, `invoice.payment_succeeded`
(each part), `invoice.paid`, `invoice.overdue`, `invoice.voided`.

**Subscriptions** — make plans (price, interval, free trial days, how a switch
into the plan is billed), then `POST /merchant-api/subscriptions` with
`{ planId, customer: { tag | email | name } }`. The answer carries the
subscription page's `url` for the customer: they start the trial or subscribe
there, which keeps their wallet or card on file. FinFusion bills each period
on schedule, prorates plan and quantity changes to the millisecond, and on a
failed charge retries on your dunning schedule before ending the subscription.
The customer manages it from their app or that page (cancel, keep, change the
method). Events: `subscription.created`, `.activated`, `.updated`,
`.trial_will_end`, `.charged`, `.payment_failed`, `.canceled`.

## 9. Webhooks

**Developers → Webhooks → Add endpoint**: a URL, the event types (or `*`), test
or live. Each delivery is signed — verify it before you trust it:

```js
import { verifyWebhook } from '@finfusion/sdk-js/server';

app.post('/webhooks/finfusion', express.raw({ type: '*/*' }), (req, res) => {
  let event;
  try {
    event = verifyWebhook(req.body, req.headers, process.env.FF_WEBHOOK_SECRET);
  } catch {
    return res.sendStatus(400);
  }
  res.sendStatus(200);      // acknowledge first…
  queue.add(event);         // …then work, de-duplicating on event.id
});
```

- `X-FF-Signature: t=<ts>, v1=<HMAC-SHA256(secret, "<ts>.<raw body>")>` (doc 12 §7's form),
  timestamps within 300 s. Pass the **raw** body.
- **At least once.** A delivery can arrive twice; de-duplicate on `event.id`
  (also `X-FF-Event-Id`). Order is not guaranteed; read the object if order
  matters.
- Answer `2xx` within 10 seconds. Anything else is retried **7 times** with
  growing gaps (1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h — scaled by the
  sandbox clock), then **dead-lettered**; your team is told, and you can resend
  one delivery or redrive them all from the delivery log, which updates live.
- The 31 event types are listed at `GET /merchants/:id/webhook-event-types`;
  the full signing specification, rotation and the SSRF rules for your URL are
  in [webhook-signing.md](webhook-signing.md).

## 10. Getting paid

| | |
|---|---|
| Fees | wallet **1.5%**; card **2.9% + 0.30** — taken from each payment |
| Reserve | **10%** of each payment, held **90 days**, then released to you |
| Settlement | **T+2**: once a day, a settlement run moves to *available* the net of every payment made two days before |
| Withdrawal | from *available* to the owner's FinFusion wallet (**Balance → Withdraw**) |

A payment of 100.00 by wallet: fee 1.50, reserve 10.00, net 88.50 — available
in the run two days after the day it was made, as a bank's T+2 counts days;
the 10.00 ninety days after that. Debts — a lost dispute's
fee, and whatever a dispute's freeze could not cover — are repaid from the next
settlements first. Read it from your server:

```js
await ff.request('GET', 'merchant-api/settlements');        // each run: gross, fees, reserve, net, debts repaid
await ff.request('GET', 'merchant-api/balance');            // pending, available, reserve, disputed, owed, withdrawable
```

The portal adds statements, the **fee statement** and a **VAT-ready report**
(JSON, CSV, PDF) per period. Every movement is a double-entry posting in
FinFusion's ledger (`docs/posting-schemes.md` §3f, S21–S30).

## 11. Disputes

A customer can dispute a live payment from their app within **120 days**, or
their card issuer can raise a **chargeback**. Either way:

1. **The disputed amount is frozen** at once — less FinFusion's fee on it,
   which FinFusion holds — from that payment's reserve and pending money, then
   your settled balance; you get `dispute.opened` and a notification with a
   deadline.
2. **Answer before the deadline** in **Disputes**: messages and evidence files
   (PDF, PNG, JPEG or plain text; 4 MB each, 20 per dispute), then *Submit*. Or
   *Accept* — you concede, and it ends as a loss.
3. **A reviewer decides.** *Won* (or withdrawn by the customer): the freeze
   returns to where it came from, and a chargeback is reversed. *Lost*: the
   customer is repaid and a **15.00** dispute fee is charged; anything the
   freeze did not cover becomes a debt the next settlements repay.

Silence past the deadline loses; a reply that was never submitted is
submitted as it stands. `GET /merchant-api/disputes` and
`…/disputes/:id` read them from your server; `dispute.updated` and
`dispute.resolved` follow every step.

## 12. The sandbox

Test mode moves no real money and needs no verification. The whole local
stack — live mode included — runs on a **sandbox clock: one day is 60
seconds** — so a payment settles one to two minutes after it was made (in the
run of its T+2 day), a reserve releases in an hour and a half, and a
month-long subscription renews within the hour. Every date the portal shows
says how long a day was when it was computed.

- **Payment outcomes:** a test checkout asks which outcome to simulate —
  succeed, decline, or a 3-D Secure challenge. A test mandate charge takes
  `testOutcome: 'succeed' | 'decline'`.
- **Settlement:** **Settlements → Run settlement now** settles what is due
  immediately.
- **Disputes:** **Disputes → Open a test dispute** disputes one of your test
  payments as a customer would, and *Decide (test)* plays the reviewer.
- **Webhooks:** a test endpoint may be `http://localhost:…`; **Send a test
  event** sends a ping.
- **The playground** (**Developers → Sandbox playground**) signs and sends any server-API
  call from the browser with a test key — the quickest way to see a request
  and its answer.

## 13. Going live — a checklist

- [ ] Business verified; live mode on.
- [ ] A **live** key, least privilege, IP-allowlisted, in a secret manager.
- [ ] A **live** webhook endpoint on **https**, its secret stored; signatures
      verified on the raw body; de-duplication on `event.id`.
- [ ] Orders fulfilled from `payment.succeeded`, never from the browser.
- [ ] Every POST sends an `Idempotency-Key` derived from your own ids.
- [ ] `mandate_revoked`, `insufficient_balance` and `payment_disputed` handled
      as outcomes, not crashes.
- [ ] Someone on the team receives dispute notifications, and knows the
      deadline is real.
- [ ] Checkout branding set; support email on the business — it is what the
      customer sees on every receipt and dispute.
