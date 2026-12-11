# Merchant suite — sequence diagrams (M06 / P06)

P06's Definition of Done asks for three: **checkout, settlement, dispute**.
They are below, with the webhook delivery that all three end in drawn once on
its own rather than three times inside them.

Every message is a real call in the tree: `services/merchant` (port 3009) and
the services it calls — `payments` for the customer's limits and feed, `money`
for the ledger (`POST /internal/ledger/entries`, the only way any money moves),
`card-issuing` for the card network. Posting schemes (S21–S30) are in
`docs/posting-schemes.md` §3f. Where a diagram and the code disagree, the code
is right and this file is a bug.

Two event streams leave the merchant service, and they are not the same thing:

- **The merchant event log** (`merchant_events`, written by
  `recordMerchantEvent` in the same transaction as the change) is what the
  *business* receives — its webhooks and its portal's event log.
- **The platform outbox** (`outbox`, `enqueueEvent`) carries the catalogue's
  events (`merchant.payment.succeeded`, `settlement.completed`,
  `dispute.opened` …) to the notification service, which tells *people* — the
  customer, and the business's team.

---

## 1. Checkout: a wallet payment through the SDK popup

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    participant B as Shop page + SDK (browser)
    participant S as Shop server
    participant G as api-gateway
    participant M as merchant
    participant W as Web /checkout/[id]
    participant P as payments
    participant L as money (ledger)

    C->>B: clicks "Pay"
    B->>B: ff.checkout({ createSession }) opens a blank popup — inside the click
    B->>S: POST /orders
    S->>G: POST /merchant-api/checkout/sessions (HMAC-signed, Idempotency-Key)
    G->>M: same
    M->>M: verify key, timestamp ±300 s, nonce once, signature · check checkout:write
    M->>M: INSERT checkout_sessions (amount, lines, expiry) · record idempotent answer
    M-->>S: { id, url, status: 'open' }
    S-->>B: sessionId
    B->>W: popup → /checkout/<id>?ff_sdk=1&ff_origin=<shop>
    W->>G: GET /checkout/sessions/<id> (public view: brand, lines, methods)
    C->>W: signs in, picks the wallet, confirms
    W->>G: POST /checkout/sessions/<id>/pay { method: 'wallet' } (JWT)
    G->>M: same
    M->>M: lock session · INSERT payments (processing) — fee, reserve, net priced (ADR-014)
    M->>P: POST /api/v1/internal/merchant-payments/authorize (the customer's limits and velocity)
    P-->>M: ok (USD equivalent recorded as pending)
    M->>L: POST /internal/ledger/entries — S21 (customer AVAILABLE → merchant PENDING_SETTLEMENT, RESERVE, fee to income)
    L-->>M: entryId
    M->>M: payment succeeded · session completed · order · mandate if asked
    M->>M: recordMerchantEvent payment.succeeded, checkout.session.completed
    M->>M: enqueueEvent merchant.payment.succeeded (fee + reserve + net = amount, checked by the contract)
    M->>P: POST /api/v1/internal/merchant-payments/<id>/complete { entryId } (the customer's feed line)
    M-->>W: { status: 'succeeded', payment }
    W->>B: postMessage { type: 'completed', paymentId } — to the shop's origin only
    B-->>C: "Thank you" (what the customer saw — not proof)
    Note over M,S: §4: the payment.succeeded webhook reaches the shop server,<br/>which fulfils the order from it
```

**A card instead of the wallet.** The limits check and S21 (steps 16–18) become card-issuing's
`/internal/acquirer/merchants/:id/cardholder-authorize` (the cardholder's
controls, an authorization hold); if the card asks for 3-D Secure the payment waits in
`requires_action` and the page opens the card's challenge, then confirms; the
capture is S22 (the card network's settlement position → the merchant's
buckets), and the card service posts the cardholder's side. **A refused
payment** posts nothing: for the wallet, `payments` is told `fail` and the
customer's limits are released; either way the page offers another try.

**Server-side alternatives**, same engine: a payment link or counter QR
(`/checkout/l/:slug` makes the session), a pay button
(`POST /checkout/buttons/:id/sessions`), the point of sale (a 15-minute
session as a QR), and `POST /merchant-api/payments/charge` against a saved
method (no customer present — the mandate is the consent).

---

## 2. Settlement: T+2, the reserve, and getting the money out

```mermaid
sequenceDiagram
    autonumber
    participant J as SettlementJob (leader lock 0x0606_0007)
    participant M as merchant (settlement)
    participant L as money (ledger)
    participant N as notification
    actor O as Business owner
    participant P as payments

    loop every tick (sandbox: a day is 60 s)
        J->>M: runDue(now)
        M->>M: for each business × currency with payments whose settleAfter (paid + 2 days) falls today:<br/>INSERT settlements (unique per business, currency, day) — gross, fees, reserve, net
        M->>M: debts first: a lost dispute's fee, a freeze's shortfall — oldest first, from this run's net
        M->>L: S23 — PENDING_SETTLEMENT → SETTLED (minus what repays debts)
        L-->>M: entryId
        M->>M: payments marked settled · run completed (posting after commit, retried with the same key)
        M->>M: recordMerchantEvent settlement.completed · enqueueEvent settlement.completed
        M->>N: (relay) "Your settlement of … is available"
        M->>M: reserve releases due (90 days after each payment)
        M->>L: S24 — RESERVE → SETTLED, per payment, what is left of its reserve
    end

    O->>M: POST /merchants/:id/withdrawals { amount } (step-up)
    M->>M: withdrawable = available − owed − in flight
    M->>L: S29 — SETTLED → the owner's wallet AVAILABLE
    M->>P: POST /api/v1/internal/merchant-withdrawals (the owner's feed line)
    M->>M: recordMerchantEvent withdrawal.succeeded
```

The balance screen and `GET /merchant-api/balance` read the ledger and
reconcile it against the payments that should be in each bucket; a difference
is shown, not hidden. In test mode the same runs happen on the sandbox's own
books (nothing is posted), and **Settlements → Run settlement now** runs them on
demand.

---

## 3. A dispute, from both sides

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer (web or phone)
    participant M as merchant (disputes)
    participant L as money (ledger)
    participant K as card-issuing
    participant N as notification
    actor B as Business team
    actor R as Reviewer (admin screen 27)

    C->>M: POST /checkout/my-payments/:id/disputes { reasonCode, reason, amount }
    M->>M: live, succeeded, own, within 120 days, ≤ disputable, no refund in flight
    M->>M: lock payment · plan the freeze: reserve → pending → SETTLED (less the fee share) · INSERT disputes (open, evidence due)
    M->>L: S26 — the plan → DISPUTED (a shortfall is recorded as unfrozen, never refused)
    M->>M: recordMerchantEvent dispute.opened · enqueueEvent dispute.opened
    M->>N: (relay) team: "A customer disputed …, answer by …" · customer: "We've opened your dispute"
    B->>M: POST /merchants/:id/disputes/:id/messages, …/files (evidence → object storage)
    C->>M: POST /checkout/my-disputes/:id/messages (either side, until it is decided)
    B->>M: POST …/submit (state: review)
    M->>N: (relay) customer: "The business replied"
    R->>M: POST /admin/disputes/:id/decide { outcome, note }
    alt won by the business (or withdrawn by the customer)
        M->>L: S27 — DISPUTED → back to exactly where S26 took it from
        opt it began as a card chargeback
            M->>K: POST …/chargebacks/:id/reverse — S30
        end
    else lost by the business
        M->>L: S28 — DISPUTED → the customer (a card leg goes through the network) · the fee share from income
        M->>L: dispute fee 15.00 — from SETTLED, or a debt the next settlements repay
        M->>M: the shortfall (if any) becomes a debt too
    end
    M->>M: recordMerchantEvent dispute.resolved · enqueueEvent dispute.resolved
    M->>N: (relay) both sides told the outcome, in each reader's language
```

**When nobody answers**, `DisputesJob` (leader lock `0x0606_0008`) decides at
the evidence deadline: a business that never replied loses; one that replied
but never pressed *Submit* is submitted as it stands. **A chargeback** enters at
step 1 from the other side — card-issuing's relay calls
`POST /internal/disputes/card-chargebacks`, and the money has already returned
to the cardholder (S20), so S26 freezes the business's share against it.

---

## 4. A webhook, from the event to the shop's server

```mermaid
sequenceDiagram
    autonumber
    participant E as merchant_events (written with the change)
    participant F as fan-out (WebhooksJob)
    participant D as dispatcher (leased, at-least-once)
    participant T as SSRF-safe transport
    participant S as Shop server

    E->>F: new event (payment.succeeded, …)
    F->>F: one webhook_deliveries row per endpoint subscribed to the type and mode
    loop until delivered or dead
        D->>D: lease due deliveries (next_retry ≤ now)
        D->>T: POST url — X-FF-Event-Id, X-FF-Timestamp, X-FF-Signature: v1=HMAC(secret, "<ts>.<raw body>")
        T->>T: resolve · refuse private, loopback, link-local addresses (outside the sandbox) · 10 s budget · read 1 KB
        T->>S: the request
        alt 2xx
            S-->>T: 200
            D->>D: delivered · webhook_attempts row · finfusion_merchant_webhook_deliveries_total{outcome="success"}
        else anything else, or no answer
            D->>D: attempt n failed → next_retry = now + [1 m, 5 m, 30 m, 2 h, 6 h, 12 h, 24 h][n] (sandbox-scaled)
            D->>D: after the 8th attempt: dead — the team is told, the portal can resend or redrive
        end
    end
```

The shop verifies the signature on the **raw** body, answers `200` first and
de-duplicates on the event id, because delivery is at least once
(`docs/merchant/webhook-signing.md`). The portal's delivery log shows every
attempt and updates live.

---

## What is not drawn

- **Invoices and subscriptions** pay through the same checkout (diagram 1) —
  an invoice's hosted page and a subscription's first period create a session;
  a renewal is a merchant-initiated charge on the saved method, retried on the
  business's dunning schedule.
- **Refunds** are S25 (S25r when a card refund is turned away by the network):
  the payment's share of the fee and reserve, then its pending, then SETTLED.
- **KYB** — identity-kyc's business case; a reviewer's approval turns live
  mode on (`merchant.onboarded`).
