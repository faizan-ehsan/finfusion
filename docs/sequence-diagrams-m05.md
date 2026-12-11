# Cards — sequence diagrams (M05 / P05)

P05's Definition of Done asks for a **card lifecycle sequence diagram**. This is
it, split into the four moments that are genuinely different rather than drawn as
one unreadable strip: issuing, an authorization that is challenged, a capture,
and the two ways money comes back.

Every message here is a real call in the tree. Where a diagram and the code
disagree, the code is right and this file is a bug.

---

## 1. Issuing a card

The only moment the PAN and CVV leave the vault without a step-up — because the
user asked for the card a second ago, which is the strongest proof of intent
there is.

```mermaid
sequenceDiagram
    autonumber
    actor U as Cardholder
    participant W as Web / Mobile
    participant G as api-gateway
    participant C as card-issuing
    participant V as Vault (AES-256-GCM)
    participant M as money
    participant N as notification

    U->>W: choose type, currency, art, optional merchant lock
    W->>G: POST /cards  (idempotency-key)
    G->>C: POST /cards
    C->>M: GET /internal/assets
    M-->>C: fiat assets + scales
    Note over C: A card in BTC would authorize in satoshis<br/>against merchants priced in dollars.<br/>Refused, with the reason named.
    C->>V: mint(scheme)
    V-->>C: PAN (Luhn, test IIN), CVV, network token
    C->>V: seal(PAN), seal(CVV)
    V-->>C: ciphertext + per-record IV
    C->>C: INSERT cards, card_controls (defaults), card_events
    C->>C: INSERT outbox (card.created)
    C-->>G: CardView + { pan, cvv }
    G-->>W: 201
    W->>U: show the secrets, once
    Note over C,N: Relay (after commit) reads card.created,<br/>finds no template, marks it published.<br/>No push: the user is looking at the screen that made it.
```

**Corrected in P5.10.** This diagram used to end with the relay calling
`POST /internal/notifications` and a push reading "Your card is ready". Both were
wrong. The route does not exist — for the whole of M05 every card event 404'd
there and retried in silence — and `card.created` has deliberately never had a
template. The diagram was drawn from intent rather than from a run, and it
described the one part of the flow nobody had observed. The relay's real call,
for the events that *do* notify, is below the authorization diagram.

**Why the secrets are in the response and nowhere else.** They are never cached,
never put in a route parameter, and never written to a store. Navigating away
loses them, which is correct — the card can be revealed again from its detail
screen behind a step-up, and a number that survived navigation would survive a
screenshot too.

---

## 2. An authorization that is challenged

The order of the steps is the whole point: **3-D Secure happens before the hold.**

```mermaid
sequenceDiagram
    autonumber
    participant S as Network simulator
    participant C as card-issuing
    participant D as Controls engine (pure)
    participant M as money (ledger)
    participant U as Cardholder app

    S->>C: POST /card-network/authorize { token, merchantId, amount, channel }
    C->>C: resolve card by network token
    Note over C: The simulator supplies a token, an amount<br/>and a merchant id. The MCC, the merchant's<br/>country, the controls and the limits are all<br/>read from the database — a simulator that<br/>could assert its own MCC could authorize<br/>gambling as groceries.
    C->>D: evaluateControls(card, controls, limits, request, now)
    D-->>C: approved

    alt card-absent above the floor, or a merchant flagged to challenge
        C->>C: INSERT authorization (pending_3ds, no hold)
        Note over C: `auth_hold_matches_status` refuses a<br/>`pending_3ds` row that holds money, so this<br/>ordering cannot be got wrong later.
        C->>C: INSERT three_ds_challenge (hashed code)
        C-->>S: 200 { status: pending_3ds, challengeId, demoCode }
        S->>U: open /cards/3ds?challengeId=…
        U->>C: POST /3ds/verify { challengeId, code }
        alt code correct
            C->>M: POST /internal/entries  (S16 — hold)
            M-->>C: entryId
            C->>C: authorization → approved, single-use consumed
            C->>C: INSERT outbox (card.auth_approved)
        else wrong, expired or abandoned
            C->>C: authorization → declined (merchant_declined)
            Note over C: It never held money, so there is<br/>nothing to release. The decline reason<br/>is the whole of the cleanup.
        end
    else no challenge needed
        C->>M: POST /internal/entries  (S16 — hold)
        C-->>S: 200 { status: approved, holdEntryId }
    end
```

**Declines split 402 / 403 and the split is not cosmetic.** A 402 means *the card
cannot pay for this* — no money, expired, consumed. A 403 means *this card is not
allowed to do this* — a control the cardholder set and can change. The merchant
treats them differently and so does the app: one offers another card, the other
offers a settings screen.

---

## 3. Capture

```mermaid
sequenceDiagram
    autonumber
    participant S as Network simulator
    participant C as card-issuing
    participant M as money (ledger)

    S->>C: POST /card-network/capture { authorizationId, amount? }
    C->>C: load authorization + its hold
    Note over C: `auth_captured_within_amount` refuses a<br/>capture larger than the authorization.<br/>The constraint, not the code, is what<br/>makes that true.
    C->>M: POST /internal/entries  (S17 — settle **only the slice captured**)
    M-->>C: entryId
    C->>C: status → captured | partially_captured
    C->>C: observe capture_delay_seconds (from the *authorization*)
    C->>C: INSERT outbox (card.captured)
```

**Capture latency is measured from the authorization, not from the request.** The
time our endpoint takes is a few milliseconds and tells nobody anything. The
interesting number is how long the cardholder's money sat held before the
merchant took it — which is what they experience, and what the seven-day expiry
exists to bound.

---

## 4. Money coming back: void, refund, chargeback

Three different things, and the difference is *what has already happened*.

```mermaid
sequenceDiagram
    autonumber
    participant S as Network simulator
    participant C as card-issuing
    participant M as money (ledger)

    rect rgb(245,245,245)
    Note over S,M: Void — the hold was never captured
    S->>C: POST /card-network/void { authorizationId }
    C->>M: S18 — release the remaining hold
    C->>C: status → voided
    end

    rect rgb(245,245,245)
    Note over S,M: Refund — the capture stands; money goes back
    S->>C: POST /card-network/refund { captureId, amount? }
    Note over C: `assert_returns_within_capture()` refuses a<br/>refund plus chargeback larger than the<br/>capture. A trigger, because two endpoints<br/>can each be individually valid and jointly<br/>wrong.
    C->>M: S19 — credit the cardholder
    C->>C: INSERT refunds, outbox (card.refunded)
    end

    rect rgb(245,245,245)
    Note over S,M: Chargeback — the cardholder disputed it
    S->>C: POST /card-network/chargeback { captureId, reasonCode }
    C->>M: S20 — credit the cardholder, debit the settlement account
    C->>C: INSERT chargebacks, outbox (card.chargeback_opened)
    end
```

The authorization stays `captured` through both. A refund and a chargeback are
rows in their own tables, not states of the authorization — which is why
`CardTransactionView.status` has no `refunded` member, and why a first draft that
gave it one failed to compile.

---

## 5. How a card event reaches the cardholder

Every diagram above ends with an `INSERT outbox` inside the transaction that
changed the state. This is what happens to those rows. Drawn from the call the
relay actually makes, after P5.10 found that the call it *used* to make had
never once succeeded.

```mermaid
sequenceDiagram
    autonumber
    participant R as card-issuing relay (5s tick)
    participant O as cards.outbox
    participant N as notification
    participant U as Cardholder app

    R->>O: pg_try_advisory_lock — one relay at a time
    R->>O: SELECT oldest 50 WHERE published_at IS NULL AND attempts < 8
    loop each row
        alt topic has a template (authorized, declined, captured, refunded, chargeback, frozen/unfrozen, order update)
            R->>N: POST /api/v1/notifications/send<br/>x-internal-key · { userId, templateKey, vars: payload }
            N->>N: render EN/UR, store in inbox
            N-->>U: in-app + push
            N-->>R: 2xx
            R->>O: SET published_at = now()
        else card.created or card.auth.requested
            R->>O: SET published_at = now()  (no template, by design)
        end
        opt the call fails
            R->>O: attempts + 1, last_error = status + body
            Note over R,O: Retried next tick. At 8 attempts the row is parked<br/>and finfusion_card_outbox_dead_lettered goes to 1.
        end
    end
    R->>R: set finfusion_card_outbox_pending / _dead_lettered
```

**Three things this diagram used to get wrong, in the code rather than on
paper.** The path was `/api/v1/internal/notifications`, which does not exist; the
internal key was not sent; and the payload went as `data`, which the DTO does
not read. Each one alone was enough to stop every notification. For the whole of
M05 each row 404'd, recorded the error, and retried — the correct behaviour for a
transient fault, and completely silent for a permanent one. The four
`finfusion_card_outbox_*` series now exist so that a permanent one shows up as a
line going the wrong way on the cards dashboard rather than as a walk written
three chunks later.

**The 3DS approval carries the stored merchant name.** `card.auth.approved` from
the challenge path used to render as `"Merchant — 42.50 USD"`, because the verify
path had no merchant id to look up. See §2 and the service README.

---

## 6. A challenge answered somewhere else: push, a new code, and "not me" (P5.11)

The purchase is made on one screen and answered on another — the mobile
screens doc's "push-triggered" challenge. The push carries no code, so the
phone asks for one; asking supersedes the old code. Either answer ends the
challenge exactly once.

```mermaid
sequenceDiagram
    autonumber
    participant W as Web (merchant side)
    participant CI as card-issuing
    participant DB as cards schema
    participant R as Outbox relay
    participant N as notification
    participant P as Phone

    W->>CI: POST /card-network/authorize (Streamly, online)
    CI->>DB: auth pending_3ds + challenge (code hashed) + card.3ds_issued
    CI->>DB: outbox card.3ds.challenged {challengeId, merchant, amount} — no code
    CI-->>W: 200 pending_3ds
    R->>N: POST /notifications/send card.3ds_challenge
    N-->>P: socket "notification" {templateKey, data}
    P->>P: snackbar "Review" → /cards/3ds?challengeId&authorizationId
    P->>CI: POST /3ds/challenge {authorizationId}
    CI->>DB: lock auth FOR UPDATE; old challenge → superseded; new challenge
    CI-->>P: 200 {challengeId', expiresAt, demoCode (sandbox only)}
    alt "That was me"
        P->>CI: POST /3ds/verify {challengeId', code}
        CI->>DB: UPDATE challenge SET verified WHERE status = issued
        Note over CI,DB: 0 rows → 409 "already answered"<br/>(a double tap never reaches the ledger)
        CI->>CI: approve → S16 hold via money
    else "That was not me"
        P->>CI: POST /3ds/verify {challengeId', decision: deny}
        CI->>DB: challenge → denied; auth pending_3ds → declined (cardholder_declined)
        CI->>DB: card.auth_declined + outbox card.auth.declined
        R->>N: card.declined push
    end
```

**Nobody answers.** The card tick calls `closeStaleChallenges()`: an `issued`
challenge past its expiry is closed as `expired` and its purchase declined as
`authentication_failed`, with the `card.auth.declined` the cardholder is owed.
Before P5.11 a purchase abandoned at the challenge sat in `pending_3ds` forever.

## 7. Apple Pay / Google Pay: provisioning, paying, removing (P5.11)

"Mocked at the adapter": the provider call is simulated, the token is not.

```mermaid
sequenceDiagram
    autonumber
    participant C as Cardholder app
    participant CI as card-issuing
    participant G as WalletProvisioningGateway (sim)
    participant DB as cards schema
    participant M as money

    C->>CI: POST /cards/:id/wallet-tokens {wallet, deviceName}
    Note over C,CI: @RequiresStepUp — 403 step_up_required first,<br/>then the step-up sheet/dialog and a retry
    CI->>CI: card active? not single-use? < 5 active tokens?
    CI->>G: provision(wallet, scheme, last4, device)
    G-->>CI: {tokenRef (opaque), dpanLast4 ≠ card last4}
    CI->>DB: card_tokens row + card.wallet_provisioned + outbox card.wallet.provisioned
    CI-->>C: 201 {id, walletName, deviceName, dpanLast4} — never tokenRef

    C->>CI: POST /cards/:id/wallet-tokens/:tokenId/tap (sandbox, Idempotency-Key)
    CI->>DB: resolve tokenRef server-side
    CI->>CI: authorize(token = tokenRef, contactless)
    CI->>DB: card_tokens (active) → card; card status, controls, limits
    CI->>M: S16 hold
    CI-->>C: 200 approved; authorization.wallet = apple_pay

    C->>CI: DELETE /cards/:id/wallet-tokens/:tokenId
    CI->>DB: status removed, removed_at; card.wallet_removed
    Note over CI,DB: a removed token resolves to nothing → 404,<br/>the same answer as a token that never existed
```

Freezing the card needs no step in this diagram: a token resolves to the card,
and the frozen check runs on the card.

---

## What is not drawn

* **The physical order simulator.** `card.jobs.ts` advances `ordered → printed →
  shipped → delivered` on a timer. It is a loop with four states and a diagram of
  it would say less than that sentence.
* **The open-hold gauge.** A periodic sweep that sets
  `finfusion_card_open_hold_minor` per asset. Same reason.
* **Admin card oversight.** `screens/admin-app.md` (#23) puts it in M13, against an approvals model
  that does not exist yet.
