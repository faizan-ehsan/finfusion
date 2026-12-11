# Threat model — the merchant suite (M06)

**Scope:** `services/merchant` (port 3009) and what it exposes — the merchant
server API (`/merchant-api/*`, HMAC-signed), the portal API (`/merchants/*`,
JWT), the customer's side (`/checkout/*`), the platform's review
(`/admin/disputes`), the one internal route (`/internal/disputes/card-chargebacks`),
outbound webhooks — plus the web pages that take money for it (the hosted
checkout, invoice and subscription pages) and `packages/sdk-js`.
**Method:** STRIDE per data flow, as `roadmap/16-security-and-compliance-baseline.md`
§7 asks ("STRIDE threat model per critical service").
**Written:** in the Phase 6 audit. It was not written during P6.1–P6.12, and
writing it found five things the phase had shipped without, and a sixth on the
way — §4 lists them, all fixed in the same commit as this file.

---

## 1. What is worth stealing

| Asset | Where it lives | If it leaks or is abused |
|---|---|---|
| **API key secrets** | `api_keys.secret_enc`, AES-256-GCM under `MERCHANT_SECRET_KEY`; shown once at creation | Anyone holding one can charge saved methods, refund, read customers — as the business, inside the key's permissions |
| **Webhook signing secrets** | `webhook_endpoints.secret_ciphertext`, same key | Forged webhooks: a shop fulfils an order nobody paid for |
| **Saved card tokens** | `payment_mandates.card_token_enc`, same key | Merchant-initiated charges on a stranger's card — still bounded by card-issuing's controls and limits, and by the mandate's business |
| **The business's balance** | the ledger (money), reached only through S21–S30 | A refund or withdrawal the business did not mean |
| **Hosted-page bearer tokens** | `invoices.public_token`, `subscriptions.public_token` — 24 base62 characters (~143 bits) | The invoice's or subscription's details; paying still needs the payer to sign in |
| **Dispute evidence** | object storage, `merchant/disputes/<id>/<item>.<ext>` | Delivery addresses, receipts, conversations |
| **The decision on a dispute** | `disputes.state`, `decided_by_user` | Moves money between a business and a customer |

---

## 2. STRIDE

### Spoofing — *acting as a business, a customer, a reviewer or a service*

| Threat | Control | Where |
|---|---|---|
| A captured server-API request replayed | Signature over `timestamp.nonce.METHOD.path?query.sha256(body)`; ±300 s; each nonce accepted once per key (`api_request_nonces`) | `api-keys/signing.ts`, `api-key.guard.ts` |
| A signed `GET` re-sent as a `POST /refunds`, or with another amount | Method, path with query and body hash are all signed | same |
| A stolen key used from elsewhere | Per-key IP allowlist (addresses or CIDR); `X-Forwarded-For` trusted only from the gateway, and only its last hop | `client-ip.ts` |
| A stolen key used at volume | 600 requests a minute per key, then `rate_limited` | `api-key.guard.ts` |
| A test key moving real money | A key is minted for one mode; live keys need an approved KYB **and** a step-up | `api-keys.service.ts` |
| A stolen portal session refunding or withdrawing | Live refunds, withdrawals and live-key creation require a step-up token; the refusal is not kept as the idempotent answer, so the retry after stepping up goes through | `refunds.service.ts`, `settlement.controller.ts`, `idempotency.service.ts` |
| A caller pretending to be card-issuing on `/internal/*` | `x-internal-key`, compared in constant time (**§4.2**); never routed by the gateway | `disputes.controller.ts`, `crypto/secrets.ts` |
| Anyone signed in deciding disputes | `PLATFORM_REVIEWER_IDS`; empty only in development — a deployment without it refuses to start (**§4.1**) | `config/env.ts` |
| A forged webhook to the shop | `X-FF-Signature: t=<ts>, v1=<hmac(secret, "<ts>.<raw body>")>`; the SDK verifies with a tolerance and in constant time | `webhooks/signing.ts`, `packages/sdk-js/src/server.ts` |

**Residual.** One `INTERNAL_API_KEY` is shared by every service, so a
compromised service can call any other's internal routes. Per-service
credentials or mTLS is M15's (recorded in `docs/known-gaps.md`).

### Tampering — *changing what is charged, refunded or decided*

| Threat | Control |
|---|---|
| A customer edits the checkout page's DOM to pay less | The amount, lines and methods are fixed when the session is created; the page only displays them. `POST /checkout/sessions/:id/pay` takes a method, never an amount |
| A pay button reused from another site with another amount | A button's amount is server-side; `allowed_origins` refuses a session from any other origin |
| Fee, reserve and net that do not add up | `fee + reserve + net = amount` is a CHECK on `payments`, and the `merchant.payment.succeeded` contract test checks it again |
| Refunds or disputes exceeding the payment | The services compute what is left (`amount − refunded − disputed`) under a row lock; the database holds the sum as well — `payments_returns_within_amount`, migration 0010 (**§4.5**); one active dispute per payment (unique index) |
| A double-clicked refund or withdrawal moving money twice | `Idempotency-Key` required on refunds, withdrawals and server-API charges, portal included (**§4.3**); same key, different body → 409. Paying a session, retrying a subscription and deciding a dispute are single-shot by construction (a unique index, an in-flight guard, a state machine) |
| Dispute evidence that is not what it says | 4 MB cap, 20 files, a content-type allowlist **and** a magic-number sniff; the storage key is server-generated; the file name is sanitised |
| A webhook URL pointed at the platform's own network (SSRF) | Private, loopback, link-local (incl. cloud metadata) and NAT64 ranges refused at save **and** at send; redirects reported, never followed; 10 s budget; 1 KB read. Local URLs are allowed only while `MERCHANT_WEBHOOKS_ALLOW_LOCAL` is on — a deployment with it on refuses to start (**§4.1**) |

### Repudiation — *"I never did that"*

The business's configuration and access changes — its profile, team, API keys,
webhooks, checkout settings, links and buttons, orders, withdrawals — write
`audit_log` (actor kind, actor id, action, target, detail) in the same
transaction. Payments, refunds, invoices and subscriptions carry their own
history (`created_by_kind` / `requested_by_kind`, `invoice_activity`,
`subscription_activity`), and each is also a `merchant_events` row. The service
only ever appends to a dispute's thread, which records every state change with its actor;
the decision records the reviewer (`decided_by_user`) and their note. Every
money movement carries its ledger `entry_id`. **Residual:** the audit log is
not hash-chained — doc 16 §8 asks that of the admin audit log, M13.

### Information disclosure

| Threat | Control |
|---|---|
| A customer reading another customer's payments or disputes | Every `/checkout/my-*` query filters on the caller's user id; a payment that is not yours is "not found", not "forbidden" |
| One business reading another's data | Every portal route resolves the caller's membership and permission first (`MerchantAccess.require`); every query is scoped by `merchant_id` **and** `mode` |
| A non-reviewer learning which disputes exist | The reviewer check runs before the dispute is read |
| A checkout or invoice URL leaking through `Referer` | `Referrer-Policy: strict-origin-when-cross-origin` on every web page (**§4.4**) |
| The SDK popup telling the wrong window the outcome | `postMessage` to the declared `ff_origin` only. It carries nothing the public session view does not, so a lying origin learns nothing new; the shop must confirm the payment from its server or a webhook, never from the message — the integration guide says so |
| A secret in a log | Secrets are encrypted at rest and returned once; only their last four characters are kept in the clear, to name them |

**Residual.** API-key, webhook and card-token secrets are encrypted under one
key held in the process environment, as `CARD_VAULT_KEY` is (ADR-012): a
database dump is not a key dump, but a process that can read its environment
can decrypt them. A KMS envelope is M15's.

### Denial of service

Per-key rate limit on the server API; the platform throttler on the portal and
public routes; webhook delivery is leased and bounded (8 attempts, then dead;
one slow endpoint cannot hold the dispatcher, 10 s each); settlement and billing
runs take a leader lock (`0x0606_0007`, `0x0606_0008`) so two instances do not
run twice; list endpoints are cursor-paginated with a capped `limit`.

### Elevation of privilege

| Threat | Control |
|---|---|
| A team member doing more than their role allows | Routes ask for permissions, never roles; one table (`access/rbac.ts`) maps the seven roles to them |
| An admin moving the business's money to themselves | Only the owner withdraws, and only to the owner's own wallet (S29) |
| Two admins removing each other | Only the owner makes or unmakes an admin; exactly one owner per business (unique index) |
| A party deciding their own dispute | The customer and every member of the business are refused, whatever the reviewer list says |
| A key with more reach than intended | Per-key permissions; a key can be revoked at once (reducing access never needs a step-up) |

---

## 3. Clickjacking — the hosted pages

The SDK opens checkout in a **popup**, never a frame, so no legitimate page
needs to frame FinFusion. Every web response now carries
`X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'`
(same-origin rather than `'none'`, because the receipt and invoice PDFs are
shown in an `<object>` from a same-origin blob). `apps/web/e2e/customer-merchant.spec.ts`
asks the running server for these headers on the checkout, payment-link,
invoice and subscription pages.

---

## 4. What writing this found — fixed with it

1. **Development defaults would have run in production.** The service starts
   with nothing set, which is right on a laptop and wrong anywhere else: the
   repository's own AES key would decrypt every API-key and webhook secret, the
   well-known internal key would open `/internal/*`, local webhooks are SSRF by
   design, an empty reviewer list lets any signed-in account decide disputes,
   and a 60-second day settles real money every two minutes. In `staging` and
   `production` the service now **refuses to start** and names each one
   (`deploymentProblems()` in `config/env.ts`, unit-tested in
   `__tests__/deployment-env.spec.ts`).
2. **The internal key was compared with `!==`**, which returns at the first
   differing character. Now `internalKeyMatches()`: both sides hashed, then
   `timingSafeEqual`.
3. **The portal's refund took no `Idempotency-Key`** — the server API's did —
   **and its withdrawal took one only if sent.** A double-click or a retried
   request after a timeout could refund, or withdraw, twice. Both now require
   one (doc 12 §2), and a step-up refusal is not stored as the key's answer.
4. **The web app sent no security headers at all** (doc 16 §2 asks for
   "CSP/HSTS/helmet"; the services have had helmet since Phase 0). The hosted
   checkout could be framed under another site's button. Fixed as §3 describes;
   `Referrer-Policy` and `Permissions-Policy` added with it.
5. **Nothing in the database held refunds plus lost disputes within the
   amount paid.** Each had its own guard and the services check the sum under a
   lock, but a future code path that skipped that check would have been free to
   return more than was paid. Migration 0010 adds the CHECK
   (`payments_returns_within_amount`; 0 of 46 766 development payments violated
   it), and `disputes.int.spec.ts` proves the database refuses an over-return
   written past the service.
6. **The admin console's shell was English-only and, in Urdu on a phone, its
   closed menu sat on-screen** — not a security fault, but found on the same
   walk through the reviewer's screens, and fixed with them.

## 5. What stays open, and whose it is

| Open | Owner |
|---|---|
| Reviewers are a list, not a role | M13 (admin RBAC) |
| One shared `INTERNAL_API_KEY` across services; the other services do not yet refuse the development default | M15 (service identity), recorded in known-gaps |
| Secrets under an environment key, not a KMS envelope | M15 |
| Audit log not hash-chained | M13 |
| A full script/style CSP for the web app (Next's inline runtime needs nonces) | M15 security sweep |
| Dispute evidence is type-checked but not virus-scanned — the platform has no scanner | M15 |
| Red-team pass | M12, per doc 16 §7 |
