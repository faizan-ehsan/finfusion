# Merchant service (M06)

Lets a business accept payments on FinFusion: register and verify the business,
run a team, integrate with API keys and webhooks, take payments through hosted
checkout, links, buttons and a point of sale, bill with invoices and
subscriptions, get paid on a T+2 schedule with a rolling reserve, and answer
disputes.

Port `3009`, Postgres schema `merchant`. It owns no balances: every movement is
one of the posting schemes S21–S30 (`docs/posting-schemes.md` §3f) through the
money service's `POST /internal/ledger/entries`.

**One service, six bounded modules** (ADR-015) — acquiring, webhooks, invoicing,
subscriptions, settlement, disputes. They share this process and this schema
and call each other only through their services' public methods, so a later
split is a deployment decision, not a data migration.

## What is built

| Sub-phase | What | Where |
|---|---|---|
| P6.1 | Merchants, business details, beneficial owners, KYB through identity-kyc, team roles and invitations, per-person alert preferences, audit trail | `merchants/`, `team/`, `access/` |
| P6.2 | API keys (test/live, granular permissions, IP allowlists, rotation with grace, revocation), HMAC request signing with timestamp + nonce replay protection, the `/merchant-api` server API | `api-keys/`, `crypto/` |
| P6.3 | Acquiring: checkout sessions, the hosted checkout's API, wallet (S21) and card (S22, with 3-D Secure) payments, refunds (S25, S25r), orders, customers, saved methods and merchant-initiated charges, payment links, static QR, pay buttons, the point of sale, checkout settings, the merchant event log, server-API idempotency, and a reconciliation job | `acquiring/`, `jobs/acquiring.job.ts`, `clients/payments.client.ts`, `clients/card.client.ts` |
| P6.4 | Webhooks: endpoints with sealed signing secrets (reveal, rotate with grace), fan-out from the event log, a leased at-least-once dispatcher with an SSRF-safe transport, eight-attempt backoff on the sandbox clock, dead-lettering with a team notification, resend, redrive, test pings, the delivery log with every attempt, retention | `webhooks/`, `jobs/webhooks.job.ts`, `docs/merchant/webhook-signing.md` |
| P6.5 | Invoicing: lines with per-line tax (exact fractional quantities and rates), numbering, drafts, sending (in-app or email), the hosted invoice and paying it through checkout, partial payments, payments recorded another way, voiding, overdue and scheduled reminders on the sandbox clock, templates, a multi-page PDF, the server API | `invoicing/`, `jobs/invoicing.job.ts`, migration 0006 |
| P6.6 | Subscriptions: plans (price fixed once used, archiving, trial, proration rule), subscribing by link or on a saved method, free trials with a method kept on file (wallet under step-up, card verified on the network at zero amount), the billing job on the sandbox clock, trial-ending notice, plan and quantity changes prorated to the millisecond or at renewal, credit and carried debt, dunning on each business's retry schedule, cancellation now or at period end, the customer's own view, the hosted subscription page | `subscriptions/`, `jobs/subscriptions.job.ts`, migration 0007, card-issuing `cardholder-verify` |
| P6.7 | Settlement: one run per business, currency and (sandbox) day — T+2 settlement (S23) and the 90-day reserve release (S24), debts repaid first, posting after commit with retry; the balance reconciled against the ledger; withdrawals to the owner's wallet (S29) into their feed; settlement detail and CSV; the fee statement and VAT-ready report as JSON, CSV and PDF; test runs on demand; the sandbox's own books | `settlement/`, `jobs/settlement.job.ts`, migration 0008, payments `merchant_withdrawals` (0024) |
| P6.8 | Disputes: opened by the customer in-app or arriving as a card chargeback; the money frozen at once (S26); a two-sided thread with evidence files in object storage; submit, accept, withdraw; the evidence deadline on the sandbox clock; the reviewer's queue and decision; won or withdrawn returns the freeze (S27) and reverses a chargeback (S30), lost repays the customer in full (S28, the card leg through the network) and charges the 15.00 fee — any shortfall a debt the next settlements repay; test-mode disputes on the sandbox's books | `disputes/`, `jobs/disputes.job.ts`, `storage/s3.client.ts`, migration 0009; card-issuing 0006 + `chargebacks/:id/reverse`; payments 0025 |
| P6.9 | Nothing new in this service. Its integration surface, used the way a merchant would use it: the JS SDK (`packages/sdk-js`, the checkout popup and pay buttons in the browser, a signed client and webhook verification on the server) and a demo merchant on its own origin (`apps/demo-shop`), walked end to end by `scripts/verify-demo-shop.mjs` | `packages/sdk-js`, `apps/demo-shop`, web `/checkout/[id]` popup mode |
| P6.10 | The merchant portal's needs: the dashboard overview, payments filtered by source and UTC day, refunds carrying their currency, and calling an in-store sale off under `pos:operate` (`POST …/pos/sessions/:id/cancel`). The 34 screens themselves live in `apps/web` at `/m` (ADR-016), walked by `scripts/verify-merchant-portal.mjs` | `acquiring/payment-queries.service.ts`, `acquiring/links.service.ts`, `acquiring/views.ts`; web `app/(merchant)`, `components/merchant`, `lib/merchant-api.ts` |
| P6.11 | The customer's side: one payment to a business (`GET /checkout/my-payments/:paymentId`); the customer-facing views declared as interfaces in `customer/customer-views.ts`, each held by `tsc` to the function that builds it (and generated into `apps/mobile/lib/core/merchant_models.dart`); a subscription failure event carries `reasonCode` so the notice can say why in the reader's language | `customer/customer-views.ts`, `disputes/disputes.service.ts`, `subscriptions/apply-outcome.ts`; web `app/(app)/disputes`, `settings/subscriptions`, `activity/[id]`; mobile `features/activity`, `features/business` |
| P6.12 | Nothing new in this service. The close-out: admin #27, the reviewer's dispute resolution center, on the existing `/admin/disputes` routes (web `app/(admin)/admin/disputes`); the merchant integration guide (`docs/merchant/integration-guide.md`); the sequence diagrams (`docs/sequence-diagrams-m06.md`); `k6/checkout-session.js` for M06's 200 ms; the acceptance walk (`scripts/verify-phase6-acceptance.mjs`); coverage measured — 92.07% lines, 83.69% branches | `app/(admin)/admin/disputes`, `components/disputes/dispute-thread.tsx`, `lib/admin-disputes.ts` |
| Phase 6 audit | `Idempotency-Key` required on the portal's refund and withdrawal (doc 12 §2); webhooks signed `t=<ts>, v1=…` with `created` in the body (doc 12 §7, ADR-017); the service refuses to start in staging/production on a development default (`deploymentProblems()`); the internal key compared in constant time; migration 0010 holds refunds plus lost disputes within the amount paid. Documents: `docs/erd-m06.md`, `docs/threat-model/m06-merchant.md`, ADR-017 | `config/env.ts`, `crypto/secrets.ts`, `settlement/settlement.controller.ts`, `acquiring/acquiring-portal.controller.ts`, `webhooks/signing.ts`, migration 0010 |

The table grows with the phase; `docs/demos/phase-6.md` is the running record.

## Endpoints (portal, JWT)

| Endpoint | Purpose |
|---|---|
| `POST /merchants`, `GET /merchants` | Register a business (the caller becomes its owner, in test mode); list the businesses the caller belongs to — the portal's merchant switcher |
| `GET /merchants/roles` | The seven team roles, what each may do, which may be invited |
| `GET /merchants/:id`, `PATCH /merchants/:id` | One business, with the caller's role and permissions; update its details. Legal name, business type and country lock once KYB is in review |
| `PUT /merchants/:id/owners` | Replace the declared beneficial owners and directors |
| `GET /merchants/:id/kyb` | Verification status, the checklist (details, owners, documents), and what identity-kyc has received. Reading it also syncs a case waiting on a reviewer |
| `POST /merchants/:id/kyb/documents` | Attach incorporation, UBO declaration or director ID. The first one opens the case — under the **owner**, whoever uploads |
| `POST /merchants/:id/kyb/submit` | Submit for review; refused with every missing item until the checklist is complete |
| `GET /merchants/:id/members`, `PATCH …/members/:userId`, `DELETE …/members/:userId` | The team; change a role; remove someone, or pass your own id to leave |
| `GET/POST /merchants/:id/invites`, `DELETE …/invites/:inviteId` | Invite by @tag, email or phone; withdraw |
| `GET /merchant-invites`, `POST /merchant-invites/:id/accept`, `…/decline` | The invitee's own inbox — it exists before they belong to any business |
| `GET/PUT /merchants/:id/notification-prefs` | Which merchant alerts the caller receives |
| `GET /merchants/:id/audit` | Who did what, newest first, cursor-paginated |

| `GET /merchants/:id/api-keys`, `GET …/api-keys/permissions` | Keys (a hint of each secret, never the secret); the permissions, presets and signing rules |
| `POST /merchants/:id/api-keys` | Issue a key; **the secret is in this response only**. Live keys need KYB (`kyb_required`) and a step-up |
| `PATCH …/api-keys/:keyId`, `POST …/:keyId/rotate`, `DELETE …/:keyId` | Rename / re-permission / re-allowlist; rotate (old secret works for `graceHours`, or stops at once if `compromised`); revoke |

Acquiring, P6.3 — every route takes `?mode=test|live` (default test) and goes
through `MerchantAccess` with the permission in brackets:

| Endpoint | Purpose |
|---|---|
| `GET /merchants/:id/payments`, `GET …/payments/:paymentId` | Payments, filterable by status, method, customer, search, `source` (`pos` is the till's history) and `from`–`to` UTC days, both included; one with its refunds, order and customer (payments:read) |
| `GET …/overview?days=7\|30\|90` | The portal dashboard (P6.10): per currency over the last N UTC days — volume, payments, failed, success rate, average ticket, fees, net, refunded, a series with every day present, the split by method and by source — plus new customers and the latest five payments (payments:read) |
| `POST …/payments/:paymentId/refunds` | Refund in full or part (payments:refund). **A live refund needs a step-up**; **Idempotency-Key required** |
| `GET …/refunds` | Refunds, each with its currency (payments:read) |
| `GET …/orders`, `GET …/orders/:orderId`, `POST …/orders/:orderId/fulfillment`, `POST …/orders/:orderId/notes` | Orders and their fulfilment and notes (payments:read / orders:write) |
| `GET/POST …/customers`, `GET/PATCH …/customers/:customerId`, `GET …/customers/:customerId/mandates`, `POST …/mandates/:mandateId/revoke` | Customers and the methods they saved (customers:read / customers:write) |
| `GET/POST …/checkout/sessions`, `GET …/checkout/sessions/:sessionId`, `POST …/:sessionId/expire` | Request a payment by link; sessions (checkout:manage to create) |
| `GET/POST …/links`, `GET/PATCH …/links/:linkId` | Payment links and static QR codes (checkout:manage) |
| `GET/POST …/buttons`, `PATCH …/buttons/:buttonId` | Pay buttons for the JS SDK (`packages/sdk-js`), with allowed origins (checkout:manage) |
| `POST …/pos/sessions`, `GET …/pos/sessions/:sessionId`, `POST …/pos/sessions/:sessionId/cancel` | The point of sale: a 15-minute session to show as a QR code, its status, and calling the sale off — which closes the QR (pos:operate, so a cashier can; in-store sessions only, P6.10) |
| `GET/PUT …/checkout-settings` | Branding, default methods, session lifetime, terms (merchant:read / checkout:manage) |
| `GET …/events`, `GET …/events/:eventId` | The merchant event log, with what became of each event's deliveries (developers:manage) |
| `GET …/webhook-event-types` | The subscribable types, and the retry policy |
| `GET/POST …/invoices`, `GET/PATCH/DELETE …/invoices/:invoiceId` | Invoices (invoices:read / invoices:write); `status` also takes `overdue` and `outstanding`; drafts only are edited or deleted |
| `GET …/invoices-summary` | Outstanding, overdue and paid in the last 30 days, per currency |
| `POST …/invoices/:invoiceId/send`, `/remind`, `/void` | Issue (a number and the payment link; live tells the customer), remind (at most every 10 minutes), void (nothing paid) |
| `POST …/invoices/:invoiceId/payments`, `DELETE …/payments/:invoicePaymentId` | Money received another way, and taking a mistaken record back |
| `GET …/invoices/:invoiceId/pdf` | The PDF |
| `GET/POST …/invoice-templates`, `GET/PATCH/DELETE …/invoice-templates/:templateId` | Templates |
| `GET/POST …/plans`, `GET/PATCH …/plans/:planId` | Plans with how many subscriptions each is billing (subscriptions:read / subscriptions:write). The price and period are fixed once anyone subscribed (`plan_in_use`); `active: false` archives |
| `GET/POST …/subscriptions`, `GET …/subscriptions/:subscriptionId` | Subscriptions — filter by status, plan, customer, or search; one with its bills, payments, method and timeline. Creating needs an active business |
| `GET …/subscriptions-summary`, `GET …/subscriptions-dunning` | MRR, counts by state, what is at risk, the last 30 days; the dunning queue with the schedule and what was recovered or lost |
| `POST …/subscriptions/:id/change`, `DELETE …/pending-change` | New plan or quantity, `effective: now \| period_end`; drop a scheduled change |
| `POST …/subscriptions/:id/cancel`, `/resume`, `/retry` | End now or at period end; withdraw a scheduled cancellation; retry an overdue bill now |
| `POST …/subscriptions/:id/test-advance` | Test mode: run the next billing moment now with a chosen outcome |
| `GET/PUT …/subscription-settings` | The dunning schedule: 1–6 retry days, each 1–30, going up |
| `GET …/balance` | Per currency: available, withdrawable, settling, reserved, frozen, withdrawing, owed (with each debt), the settlement and release schedule, and — live — the ledger reconciled against the payments behind it (finance:read) |
| `GET …/settlements`, `GET …/settlements/:settlementId`, `GET …/:settlementId/export` | Runs, newest first (status, asset); one run with the payments it settled, the reserves it released and the debts it repaid; every line as CSV (finance:read) |
| `POST …/settlements/test-run` | Test mode only: settle every test payment now — `includeReserve` releases reserves too (developers:manage) |
| `GET …/withdrawals`, `POST …/withdrawals` | Withdrawals; withdraw `{ asset, amount }` to the owner's own wallet — **owner only, step-up, live, active business**; **Idempotency-Key required** (finance:read / balance:withdraw) |
| `GET …/statements`, `GET …/statements/export?format=csv\|pdf` | The fee statement and VAT-ready figures for `from`–`to` (UTC days, this month by default, at most 366 days), per currency (finance:read) |
| `GET …/disputes`, `GET …/disputes/summary`, `GET …/disputes/:disputeId` | Disputes (state, `active=true`); per currency what is open and at risk, due within two days, won and lost in 90 days; one dispute with the payment, the frozen money bucket by bucket, the thread and the `actions` open to the reader (disputes:read) |
| `GET …/disputes/:disputeId/files/:itemId` | An evidence file, always as an attachment with `nosniff` (disputes:read) |
| `POST …/disputes/:disputeId/messages`, `POST …/files` (multipart `file`, `description`) | Reply; add evidence — PDF, PNG, JPEG or text, at most 4 MB, 20 per dispute, the bytes checked against the type. The first reply moves the dispute to `evidence` (disputes:respond — allowed while suspended) |
| `POST …/disputes/:disputeId/submit`, `/accept` | Send the response for review (needs something said); concede now (disputes:respond) |
| `POST …/disputes/test`, `POST …/disputes/:disputeId/test-decide` | Test mode only: dispute a test payment as its customer would; decide it as the reviewer would (developers:manage) |
| `GET/POST …/webhooks`, `GET/PATCH/DELETE …/webhooks/:endpointId` | Webhook endpoints: URL, events, on/off, health and the last 24 hours (developers:manage). Live needs KYB and a step-up |
| `POST …/webhooks/:endpointId/secret`, `POST …/rotate-secret` | Reveal (audited; live needs a step-up) and rotate the signing secret |
| `POST …/webhooks/:endpointId/test`, `POST …/redrive` | A `webhook.test` ping, sent now; queue every dead event again |
| `GET …/webhooks/:endpointId/deliveries`, `GET …/webhook-deliveries/:deliveryId`, `POST …/resend` | The delivery log, one delivery with every attempt and its body, and resend |

## The customer's side (`/api/v1/checkout`)

Public routes keep the platform's per-IP throttle; paying a live checkout needs
the customer's own token.

| Endpoint | Purpose |
|---|---|
| `GET /checkout/sessions/:id` | What the hosted page shows — the business, the items, the amount, the methods, where a payment stands. No customer email, no metadata, no fee |
| `POST /checkout/sessions/:id/pay` (JWT) | Pay a live checkout: `{ method: wallet\|card, cardId?, savePaymentMethod?, presentment?: online\|tap }`. A refusal keeps its code: `step_up_required`, `declined` with the card's issue, `limit_exceeded`, `insufficient_funds` |
| `POST /checkout/sessions/:id/confirm` (JWT) | After 3-D Secure on `/3ds/verify`: capture and finish |
| `POST /checkout/sessions/:id/test-pay`, `…/test-confirm` | A test checkout, with a chosen outcome; the test 3-D Secure code is `424242` |
| `GET /checkout/links/:slug`, `POST /checkout/links/:slug/sessions` | A payment link or static QR code, and opening a session from it |
| `GET /checkout/invoices/:token`, `GET …/:token/pdf`, `POST …/:token/pay` | A hosted invoice, its PDF, and opening a checkout for all or (where allowed) part of what is owed |
| `GET /checkout/buttons/:id`, `POST /checkout/buttons/:id/sessions` | A pay button's public config, and a click on it — refused from an origin the merchant did not allow |
| `GET /checkout/mandates`, `POST /checkout/mandates/:id/revoke` (JWT) | The businesses the customer let charge them, and stopping one |
| `GET /checkout/subscriptions/:token`, `POST …/:token/checkout` | A subscription offer and its terms; a checkout for its first period, or for what a past-due one owes (the method paid with is kept) |
| `POST /checkout/subscriptions/:token/start-trial` (JWT, step-up), `…/test-start-trial` | Start a free trial with the wallet or a card kept on file — nothing charged today |
| `GET /checkout/my-subscriptions`, `GET …/:id`, `POST …/:id/cancel`, `/resume`, `/payment-method` (JWT) | Every live subscription the user pays; cancel (to the end of the paid period), keep it after all, or pay it another way (step-up; an overdue bill is retried on it at once) |
| `GET /checkout/my-payments` (JWT) | The user's payments to FinFusion businesses, with what of each can still be disputed and until when (120 days) |
| `GET /checkout/my-payments/:paymentId` (JWT) | One of them — what the transaction detail screen asks (web #15, mobile #14) before it offers "Dispute". Someone else's, a test one, or one that did not succeed reads as not found (P6.11) |
| `POST /checkout/my-payments/:paymentId/disputes` (JWT) | Dispute it: `{ reasonCode, reason, amount? }` — all that is left by default |
| `GET /checkout/my-disputes`, `GET …/:id`, `GET …/:id/files/:itemId`, `POST …/:id/messages`, `/files`, `/withdraw` (JWT) | The user's disputes at every business, the thread, adding to it, and withdrawing one they opened. The money plumbing is the business's, not shown here |

## The reviewers (`/api/v1/admin/disputes`)

| Endpoint | Purpose |
|---|---|
| `GET /admin/disputes?state=` | The queue — live disputes in one state, `review` by default; oldest first while being decided |
| `GET /admin/disputes/:id`, `GET …/:id/files/:itemId` | Both sides of the thread, the money, the evidence |
| `POST /admin/disputes/:id/messages`, `POST …/:id/decide` | Ask either side; decide `{ outcome: won \| lost, note? }`, recorded against the reviewer |

Until the admin RBAC module (M13), a reviewer is whoever `PLATFORM_REVIEWER_IDS`
lists — any signed-in account when it is empty, as admin KYC is today — and
**never a party to the dispute**: not its customer, not a member of the business's
team (`party_to_dispute`).

## The server API (API key, HMAC)

`/api/v1/merchant-api/*` — its own gateway prefix, because `/payments` and
`/refunds` belong to the payments service and one prefix must not mix a user
token with an API key. Every request carries:

| Header | Value |
|---|---|
| `X-FF-Key` | the key id, `ffk_test_…` or `ffk_live_…` |
| `X-FF-Timestamp` | unix seconds, within five minutes of the server |
| `X-FF-Nonce` | new for every request, 16–64 of `[A-Za-z0-9_-]` |
| `X-FF-Signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<nonce>.<METHOD>.<path with query>.<sha256 hex of the raw body>` |

The service checks, in order: the key exists, is active and unexpired, its
merchant is active (and verified, for a live key); the timestamp; the
signature over the **exact** body bytes (the service keeps `req.rawBody`); the
IP allowlist, against the address the gateway appended to `X-Forwarded-For`
(trusted only from a loopback hop); the nonce has not been used by this key in
the window; then the route's permission. Each refusal names its reason. 600
requests a minute per key. Responses carry `X-FF-Mode: test|live`.

| Endpoint | Permission |
|---|---|
| `GET /merchant-api/account` | any valid key — who the key acts as |
| `POST /merchant-api/checkout/sessions` | checkout:write — Idempotency-Key optional |
| `GET /merchant-api/checkout/sessions`, `GET …/:id`; `POST …/:id/expire` | payments:read; checkout:write |
| `POST /merchant-api/payments/charge` | payments:write — **Idempotency-Key required**. Charges a saved method; answers with the payment whatever happened (`status: failed` with a reason is an answer) |
| `GET /merchant-api/payments`, `GET …/payments/:id` | payments:read |
| `POST /merchant-api/refunds` | refunds:write — **Idempotency-Key required** |
| `GET /merchant-api/refunds`, `GET …/refunds/:id`, `GET /merchant-api/orders`, `GET …/orders/:id` | payments:read |
| `POST/PATCH /merchant-api/customers…`, `POST /merchant-api/mandates/:id/revoke` | customers:write |
| `GET /merchant-api/customers…`, `GET …/customers/:id/mandates` | customers:read |
| `GET /merchant-api/events` | payments:read — the event log, for polling or catching up |
| `POST /merchant-api/invoices` | invoices:write — Idempotency-Key optional; `send: true` issues it at once |
| `GET /merchant-api/invoices`, `GET …/invoices/:id`, `GET …/invoices/:id/pdf` | invoices:read |
| `POST /merchant-api/invoices/:id/send`, `/remind`, `/void`, `/payments` | invoices:write |
| `POST /merchant-api/plans`, `POST /merchant-api/subscriptions` | subscriptions:write — Idempotency-Key optional. With `mandateId` a subscription starts at once; otherwise send the customer its `url` |
| `GET /merchant-api/plans…`, `GET /merchant-api/subscriptions…` | subscriptions:read |
| `POST /merchant-api/subscriptions/:id/change`, `/cancel`, `/resume` | subscriptions:write |
| `GET /merchant-api/settlements`, `GET …/settlements/:id`, `GET /merchant-api/balance` | settlements:read — read-only: money leaves a business only from the portal, by its owner |
| `GET /merchant-api/disputes`, `GET …/disputes/:id` | disputes:read — read-only: evidence is a person's to give, from the portal |

**Idempotency.** The same `Idempotency-Key` and body answer the first response
— success or refusal — for 24 hours; the same key with a different body is a
409 `idempotency_conflict`. An outage releases the key so the retry really runs.

**From Node**, `@finfusion/sdk-js/server` signs all of this, adds an
Idempotency-Key to every POST and turns refusals into `FinFusionApiError`; its
README has the scheme and fixed test vectors. `apps/demo-shop` is a complete
integration.

## How a payment happens

**Wallet (S21).** payments is asked first — the customer's tier limits,
velocity and step-up (a first purchase at a verified business is *not* a
new-recipient step-up, a large one still is) — and records it pending, so it
counts against the limits at once. Then S21 posts; then payments is told the
outcome, for the customer's feed.

**Card (S22).** card-issuing's acquirer authorizes the customer's card by id
(never its number or token from the browser); 3-D Secure applies; the merchant
service captures, then posts S22. A saved card is charged later as a
merchant-initiated authorization — no 3-D Secure, the card's controls and
limits still apply.

**Uncertainty is a state.** Every step after the first can time out after
succeeding. Each carries a key derived from the payment id (`merchant-pay:`,
`cit:`, `capture:`), so a payment in doubt stays `processing` and the
reconciliation job asks again with the same key. The same for refunds.

**Pricing** (ADR-014): wallet 1.5%, card 2.9% + 0.30, 10% rolling reserve for
90 sandbox days, minimum 0.50. Refunds return the fee in proportion (the final
refund returns the rest), then draw reserve, that payment's pending, then
`SETTLED`; a refund the merchant cannot cover is refused with the amount short.

**Test mode** runs everything and posts nothing.

## Access control

Every route that names a merchant goes through `MerchantAccess`:

- **A stranger gets 404**, exactly as for a merchant that does not exist — P06
  §Security's "IDOR across merchants", without an enumeration oracle.
- **A teammate whose role falls short gets 403** naming what the role cannot do.
- Routes ask for a *permission* (`payments:refund`), never a role; the table is
  `access/rbac.ts`. Two rules sit outside it: only the owner withdraws (the money
  lands in their personal wallet), and only the owner makes or unmakes an admin.

## Business verification (KYB)

Decided in identity-kyc, beside personal KYC and the admin review queue, through
its `/internal/kyb/*` routes. A business case carries the merchant as its
subject, and approving it **does not change the owner's personal tier** — the
business was verified, not the person.

The decision reaches this service by polling (`KybSyncJob`), not a callback:
identity-kyc is core identity and must not know about a product built on it. A
page load syncs too, so an owner never waits on the tick. The write is
conditional on the status it read, so the job and a page load racing produce one
`merchant.onboarded`, not two.

## Events and notifications

Every event is checked against its contract in `@finfusion/events` **before** it
is written to the outbox (`events/outbox.ts`) — a contract violation is an
exception in the request that caused it, not a malformed row a consumer misreads
later. The relay has three audiences: the merchant's **team** (filtered by role,
then by each person's preferences), the **customer**, and an **addressed**
recipient such as an invitee.

| Topic | Who is told | Template |
|---|---|---|
| `merchant.onboarded` | Team members with `kyb:manage` who want it | `merchant.onboarded` |
| `merchant.kyb.action_required` | Same | `merchant.kyb_action_required` |
| `merchant.member.invited` | The invitee | `merchant.member_invited` |
| `invoice.sent` (live) | The customer: in the app with a FinFusion account, otherwise **by email** (`send-email`) — `merchant.invoice_sent`, or `merchant.invoice_reminder` for a reminder | `merchant.invoice_sent` / `_reminder` |
| `invoice.paid` (live) | Team members with `invoices:read` who want it (owner, finance) — each payment, part or whole | `merchant.invoice_paid` / `_partially_paid` |
| `webhook.failed` | Team members with `developers:manage` who want it (owner, admin, developer by default) | `merchant.webhook_failed` |
| `subscription.charged` (live) | The subscriber, naming the plan and the period paid for. The generic "charged you" for the same payment is not sent as well | `merchant.subscription_charged` |
| `subscription.payment_failed` (live) | The subscriber (when it will be tried again — or that it has ended) and the team with `subscriptions:read` who want it (owner, finance) | `merchant.subscription_payment_failed` / `_ended_unpaid`; team `_payment_failed_team` / `merchant.subscription_lost` |
| `subscription.trial_ending` (live) | The subscriber, three days before the trial turns into a charge, with the amount | `merchant.subscription_trial_ending` |
| `settlement.completed` (live) | Team members with `finance:read` who want it (owner, finance) — unless the run made nothing available | `merchant.settlement_completed` |
| `merchant.withdrawal.completed` | The owner (`balance:withdraw`) | `merchant.withdrawal_completed` |
| `dispute.opened` (live) | The team with `disputes:read` who want it (owner, admin, finance, support), with the frozen amount and the deadline. Not the customer: they opened it, or their card issuer told them | `merchant.dispute_opened` / `merchant.chargeback_opened` |
| `dispute.updated` (live) | Whichever side did not act: the team when the customer writes, the reviewer writes, or the deadline submits their response; the customer when the business replies or submits, or the reviewer writes | `merchant.dispute_customer_replied` / `_under_review` / `_reviewer_message`; customer `merchant.dispute_business_replied` / `_submitted_customer` |
| `dispute.resolved` (live) | The team, by outcome; a wallet customer repaid, or a customer whose dispute was declined. A card customer hears from the card side, which moves their money (`card.dispute_refunded`, `card.chargeback_reversed`) | `merchant.dispute_won` / `_lost` / `_withdrawn`; `merchant.dispute_refunded_customer` / `_declined_customer` |
| `webhook.delivered` | Nobody — a platform signal. The relay publishes topics with no audience in one statement, so they never queue ahead of a notification | — |

## Invoicing

An invoice moves no money; it is paid by **payments** (ADR-015). The hosted
invoice (`/invoice/[token]` on the web app) opens an ordinary checkout session
with `source: 'invoice'`, and when that payment succeeds the acquiring engine
applies it to the invoice **in the same transaction** (`invoicing/apply-payment.ts`)
— once per payment, keyed on it. A payment that lands after the invoice was paid
by another tab, or voided, still counts: the business sees an overpayment to
refund rather than money that vanished.

- **Arithmetic** (`invoicing/money.ts`): quantity in thousandths, tax in basis
  points, each line rounded half-up once — subtotal, then tax on it — and the
  invoice the sum of its lines. The migration's CHECKs hold the totals to it.
- **Customers** by id, by email (found case-insensitively, or created), or by
  FinFusion @tag (linked to their account, told in the app).
- **The clock** (`jobs/invoicing.job.ts`): overdue once (`invoice.overdue`), and
  reminders 3 days before, on, 3 and 7 days after the due date — the latest only
  if several came due together. `next_reminder_at` is stored so the job reads only
  invoices with work to do.
- **The PDF** renders on request from the platform's PDF writer, multi-page with
  the table header repeated and "Page n of N". It changes with every payment, so
  it is not stored. Latin-1 only — see `known-gaps.md`.
- **Test mode** sends nothing to anyone (ADR-014 §7); the link works.

## Subscriptions

A subscription moves no money either: every charge is a merchant-initiated
**payment** on the customer's saved method (`AcquiringService.chargeMandate`),
`source: 'subscription'`, tied to the bill it pays — one row per period in
`subscription_cycles`. What the payment does to the subscription is decided
inside the payment's own transaction (`subscriptions/apply-outcome.ts`), so a
charge whose outcome is only known later, from the reconciliation job, still
lands on the right period.

- **Starting.** With a `mandateId` the subscription starts at once. Otherwise
  it waits, `incomplete`, for the customer at `/subscribe/[token]` on the web app:
  without a trial they pay the first period at an ordinary checkout that keeps
  the method; with one they keep a method on file and nothing is charged. A live
  wallet needs a step-up; a card is verified on the network at zero amount
  (card-issuing `POST /internal/acquirer/merchants/:id/cardholder-verify`: frozen,
  expired, online-off, blocked category, wrong currency and single-use are
  refused, nothing is held). An unstarted subscription lapses after 24 hours.
- **The calendar** (`billing.ts`). Periods are counted from an anchor, never
  from the last period, so 31 January renews on 28 February and then on 31 March.
  On the sandbox clock a month is 30 sandbox days.
- **The billing job** (`jobs/subscriptions.job.ts`, every `MERCHANT_TICK_MS`):
  lapses, trial notices (3 days before the end, or at once for a shorter trial),
  then everything due — a trial ending, a renewal, a retry, a cancellation at
  period end. Each subscription is claimed with a 2-minute lease before it is
  charged, and a crash mid-charge is found when the lease runs out. A suspended
  business's subscriptions pause rather than fail.
- **Changing plans.** Same billing period: the unused part of the old plan is
  credited and the rest of the period on the new one charged, both in proportion
  to the time left and rounded half-up once; the switch happens when that charge
  succeeds. A different period starts a new one now. A difference too small to
  charge on its own is carried to the next renewal, and credit is used there —
  never so much that what is left is below the minimum charge. `period_end`
  schedules the switch for the renewal.
- **Dunning.** A failed renewal goes `past_due`; it is retried on the business's
  schedule (default 1, 3, 5, 7 days after the first failure); after the last
  try the bill is written off and the subscription ends (`dunning`). A refusal
  before any payment exists — a revoked method — is the same kind of attempt.
  The customer can pay what is owed at a checkout, or give a new method, which
  retries at once. A payment that lands after its bill was settled becomes credit.
- **Cancelling.** The business: now (default on the server API) or at period
  end. The customer: always at the end of what they paid for — a trial ends
  without a charge.

## Settlement

`settlement/` — the run, the balance, withdrawals and statements. ADR-014 decides
the money; `docs/posting-schemes.md` §3f S23, S24 and S29 are the entries.

- **The schedule** (`jobs/settlement.job.ts`, leader lock `0x0606_0007`, every
  `MERCHANT_TICK_MS`). One run per business × mode × currency × day — the
  partial unique index of migration 0008 makes a second scheduled run for the
  same day impossible. It takes every payment whose T+2 falls on or before
  today ("paid on Monday, settled on Wednesday": due when `settle_after` is
  before the next day starts) and every reserve whose 90 days have come. On the
  sandbox clock a day is a minute.
- **Built under a lock, posted after commit.** The payments are locked in id
  order; each one's pending remainder is what it settles (ADR-014 §5 — refunds
  and freezes already drew theirs), stored on the payment with the run's id; the
  totals are stored under CHECKs that are the contract's two equations. A
  payment with a refund still in flight waits for the next run. Debts (lost
  dispute shortfalls, unpaid dispute fees — P6.8 creates them) are repaid first,
  losses before fees, oldest first, and itemised in `debt_recoveries`. Then S23
  and an S24 per released reserve post, keyed by the run and the payment; a
  failure leaves the run `pending` and the job retries with the same keys, so
  nothing posts twice.
- **The balance.** Live figures are the ledger's (`PENDING_SETTLEMENT`,
  `SETTLED`, `RESERVE`, `DISPUTED`), and each answer carries a reconciliation:
  pending and reserve against the payments' remainders — `ok`, `in_flight`
  while an entry is between a row and the ledger, or `mismatch` (logged as an
  error). Withdrawable is available less debts owed and withdrawals in flight.
  Test figures come from the sandbox's own books (`sandbox-balance.ts`), which
  the refund path also checks: a test refund the sandbox balance cannot cover is
  refused as live would refuse it.
- **Withdrawals (S29).** Owner only, step-up, live, to the owner's own wallet;
  decided under a lock on the business; the ledger's I4 guard refuses an
  overdraft regardless. payments is told for the owner's feed
  (`merchant_withdrawal`, with a receipt) until it hears.
- **Statements.** Per period and currency: sales by method at the published
  rates, fees charged and returned, refunds, reserve held and released,
  settlements, recoveries, withdrawals — and the VAT-ready figures: tax the
  business invoiced by rate (by issue date), sales with no tax breakdown, and
  FinFusion's fees, on which no tax is itemised because the ledger posts none.
  JSON, CSV (UTF-8 with a BOM) and a multi-page PDF.
- **Test mode** settles on schedule like live, and on demand
  (`POST …/settlements/test-run`), posting nothing.

## Disputes

`disputes/` — ADR-014 §3–§4 decide the money; `docs/posting-schemes.md` §3f S26,
S27, S28 and S30 are the entries.

- **Two ways in.** A customer disputes a live payment from FinFusion within 120
  days (`not_received`, `not_as_described`, `duplicate`, `unrecognised`,
  `canceled`, `other`), for all of it or part. Or a cardholder disputes a card
  purchase at their bank: card-issuing posts the chargeback (S20 — they have
  their money back) and its relay delivers it to `POST
  /internal/disputes/card-chargebacks`, idempotent on the chargeback. A
  chargeback for a payment already in a customer's dispute takes that dispute
  over; one the acquirer started (a dispute this service lost, returned through
  the network) is ignored.
- **The freeze (S26).** Planned with the payment locked — the disputed amount
  less its proportional fee, drawn as a refund would be: that payment's reserve,
  its pending, then `SETTLED`, which is never taken below zero; what it cannot
  cover is recorded as `unfrozen` and the dispute opens anyway (§4). Posted
  after commit, keyed by the dispute. A refusal (`SETTLED` moved between the read
  and the post) re-plans and posts again; an outage is retried by the job with
  the same plan. While a freeze or release is between the row and the ledger,
  settlement leaves the payment alone, and a withdrawal cannot take what the
  freeze was promised.
- **The thread.** `open` → `evidence` (the business's first reply) → `review`
  (submitted — by the business, or by the deadline if it had said something) →
  `won` / `lost` / `withdrawn`. Messages and files from both sides, and the
  reviewer's, ordered by an identity column. Files go to MinIO under
  `merchant/disputes/<disputeId>/`, checked by their first bytes, served only as
  attachments. Refunds are refused while a dispute is open.
- **The deadline** (`jobs/disputes.job.ts`, leader lock `0x0606_0008`): 7 sandbox
  days to answer. A business that never answered loses; one that answered is
  submitted as it stood. The job also resumes interrupted money steps and keeps
  the aging gauges.
- **Won or withdrawn (S27).** The freeze returns bucket by bucket — or to
  `SETTLED` for a part whose bucket emptied meanwhile (the payment settled, its
  reserve was released). A cardholder's chargeback the business won is reversed
  through the network (S30): what the cardholder still has comes back from
  their wallet, the rest is the issuer's loss.
- **Lost (S28).** The customer is repaid in full — from the freeze, the
  proportional fee from income, any shortfall from platform losses (owed by the
  business as a debt). A wallet customer's feed is told; a card customer's money
  goes back through the network (an acquirer chargeback, unless the cardholder's
  own chargeback already did it). Then the 15.00 fee from `SETTLED`, as much as
  is there; the rest owed. Every step is stored before it posts and keyed by the
  dispute, so a retry after a lost reply posts nothing twice.
- **Test mode** does all of it but post: the freeze and fee come from the
  sandbox's books (`sandbox-balance.ts`), and the business can open and decide
  test disputes itself.

## Webhooks

`docs/merchant/webhook-signing.md` is the merchant-facing spec. Inside:

- **Fan-out** (`WebhookDispatcher.fanOut`) turns each new `merchant_events` row into
  one delivery per enabled endpoint of that merchant and mode that subscribes to
  the type and existed when the event happened, and marks the event dispatched —
  one statement, so a repeat makes nothing twice.
- **Dispatch** claims due deliveries with `FOR UPDATE SKIP LOCKED`, bumping the
  attempt and pushing `next_attempt_at` a 60-second lease out; a dispatcher that
  dies mid-request leaves a delivery that comes due again. At least once.
- **Transport** (`transport.ts`) is `node:http` with a `lookup` hook that refuses
  private addresses at connect time (DNS rebinding), no redirects, a 10-second
  budget, and the first kilobyte of the answer.
- **Retries** 1 m, 5 m, 30 m, 2 h, 6 h, 12 h, 24 h (±10%), scaled by the sandbox
  day; after the eighth attempt the delivery is `dead`, the endpoint `failing`,
  and the team told. Test pings get one try.
- **Retention** — final deliveries older than 30 days are swept with their attempts.

## Configuration

| Variable | Default | Why |
|---|---|---|
| `MERCHANT_SERVICE_PORT` | `3009` | |
| `MERCHANT_SANDBOX_DAY_SECONDS` | `60` | Length of a settlement "day" (ADR-014 §6). T+2 is two minutes in the sandbox |
| `MERCHANT_TICK_MS` | `5000` | Worker cadence |
| `MERCHANT_WEBHOOK_TICK_MS` | `1000` | The webhook dispatcher's cadence — a `payment.succeeded` ships an order |
| `MERCHANT_SECRET_KEY` | dev key | AES-256 key for API-key and webhook secrets at rest |
| `MERCHANT_WEBHOOKS_ALLOW_LOCAL` | `true` | Sandbox only — allows `http://localhost` webhook URLs and private addresses, for the demo shop. **Must be `false` anywhere else** (SSRF) |
| `WEB_URL` | `http://localhost:3000` | Where hosted checkout lives (ADR-016) |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` | local MinIO, `finfusion-local` | Dispute evidence, under `merchant/` |
| `PLATFORM_REVIEWER_IDS` | empty | Who may review disputes until M13: comma-separated user ids; empty lets any signed-in account in (development). A party to a dispute never can |

**In `staging` and `production` the service refuses to start** if
`INTERNAL_API_KEY`, `MERCHANT_SECRET_KEY` or `S3_SECRET_KEY` is still the
development default, if `MERCHANT_WEBHOOKS_ALLOW_LOCAL` is on, or if
`PLATFORM_REVIEWER_IDS` is empty — and in `production` if a day is not 86 400
seconds. The error names every one (`deploymentProblems()` in `config/env.ts`;
`docs/threat-model/m06-merchant.md` §4).

## Tests

```
pnpm --filter @finfusion/merchant-service test -- --coverage
```

Unit tests for RBAC, the KYB checklist, alert preferences, the money math and
the contract check; integration tests against real Postgres with HTTP stand-ins
for money, payments, card-issuing, identity-kyc, user-profile, notification and
object storage.

Since P6.7 the suite runs in **its own database**, `finfusion_merchant_test`,
which the harness creates on first use — the live payments it makes are posted to
a fake ledger, and in the stack's database the real jobs (settlement above all)
would act on them. So it runs with the stack up. `MERCHANT_TEST_DATABASE_URL`
points it elsewhere; pointed at the stack's own database it refuses to run while
the service is up on 3009. Live: `node scripts/verify-merchant.mjs`.
