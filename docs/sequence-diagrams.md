# Money Core — sequence diagrams (M02 §12)

Three flows every later module builds on: **posting** (how any value movement
reaches the ledger), **convert** (the S3 two-leg FX flow), and **demo funding**
(S1, triggered by KYC approval). Each diagram is traced against the real code —
file references are given so the diagram can be re-checked as the code evolves.

Conventions: `alt` = branch, `rect` = database transaction, `Note` = invariant
that must hold at that point.

---

## 1. Posting a journal entry

The correctness heart of the system. Everything else in FinFusion — convert,
funding, transfers, fees, holds — is a caller of this one path.

Source: `services/money/src/ledger/ledger.service.ts` (`postEntry`).

```mermaid
sequenceDiagram
    autonumber
    participant Caller as Domain service<br/>(FX / funding / transfers)
    participant Ledger as LedgerService
    participant PG as Postgres (money schema)
    participant Events as LedgerEventsService
    participant Relay as OutboxRelay
    participant Metrics as MoneyMetrics

    Caller->>Ledger: postEntry({type, idempotencyKey, postings[]})

    Ledger->>Ledger: validate()
    Note over Ledger: I1 SUM(DR)=SUM(CR) per asset<br/>I2 every amount > 0<br/>I3 amounts are integer minor units

    Ledger->>PG: SELECT entry WHERE idempotency_key = ?
    alt key already used (replay)
        PG-->>Ledger: existing entry id
        Ledger-->>Caller: {entryId, replayed: true}
        Note right of Ledger: I6 a replay never creates<br/>a second entry
    else new entry
        rect rgb(238, 242, 255)
        Ledger->>PG: BEGIN
        loop account codes, sorted ascending
            Ledger->>PG: SELECT pg_advisory_xact_lock(hashtext(code))
        end
        Note over Ledger,PG: Sorted lock order makes deadlock<br/>impossible; hot accounts serialize<br/>instead of losing updates (ADR-005)

        Ledger->>PG: upsert accounts (chart of accounts)
        Ledger->>PG: INSERT journal_entries (unique idempotency_key)
        Ledger->>PG: INSERT postings[]
        Ledger->>PG: SELECT available balance per debited user account
        alt any user account would go negative
            Ledger->>PG: ROLLBACK
            Ledger-->>Caller: 422 insufficient funds
            Note right of Ledger: I5 available balance<br/>never goes below zero
        else funds sufficient
            Ledger->>PG: INSERT outbox('ledger.entry.posted')
            Ledger->>PG: COMMIT
        end
        end

        Note over PG: I7 DB triggers reject UPDATE/DELETE<br/>on journal_entries and postings —<br/>the ledger is physically append-only

        Ledger->>Metrics: entries.inc(type), postings.inc(asset, direction)
        Ledger->>Events: publish(ledger.entry.posted, userIds, assets)
        Events-->>Caller: (SSE fan-out to that user's browser tabs)
        Relay->>PG: drain outbox row
        Ledger-->>Caller: {entryId, replayed: false}
    end
```

**Concurrency note.** The advisory locks are what make the roadmap's critical
property test pass: 25 parallel converts against one hot account leave the
balance exactly `10000.00 → 9975.00`, with zero drift
(`node scripts/verify-phase2.js 25`).

---

## 2. FX convert (posting scheme S3)

A conversion is **two balanced legs in one entry** — never "subtract here, add
there". The spread is booked as income at the same moment, so the books balance
per asset at every instant.

Source: `services/money/src/fx/fx.service.ts` + `ledger/templates.ts` (`fxConvert`).

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Web as Web / Mobile
    participant GW as API Gateway
    participant FX as FxService
    participant Rates as RateEngine
    participant Ledger as LedgerService
    participant PG as Postgres

    User->>Web: pick USD → PKR, amount 100
    Web->>GW: POST /api/v1/fx/quote
    GW->>FX: quote(userId, USD, PKR, 100)
    FX->>Rates: midRate(USD, PKR)
    Rates-->>FX: deterministic drifting rate
    FX->>FX: apply spread (bps) → fee, netToAmount
    FX->>PG: INSERT fx_quotes (expires_at = now + 30s, used = false)
    FX-->>Web: {quoteId, rate, fee, netToAmount, ttlSeconds: 30}
    Web-->>User: locked rate + 30s countdown

    alt user waits past 30s
        User->>Web: Confirm (late)
        Web->>GW: POST /fx/convert {quoteId}
        GW->>FX: convert()
        FX->>PG: SELECT quote
        FX-->>Web: 409 quote expired
        Web-->>User: "Rate expired — get a new quote"
        Note over FX: quote GC later deletes it<br/>(M02 §4)
    else confirmed within 30s
        User->>Web: Confirm
        Web->>GW: POST /fx/convert {quoteId} + Idempotency-Key
        GW->>FX: convert(userId, quoteId, idemKey)
        FX->>PG: SELECT quote FOR UPDATE
        alt already used
            FX-->>Web: 409 quote already used
        else fresh
            FX->>PG: UPDATE fx_quotes SET used = true

            FX->>Ledger: postEntry(fx_convert_out) — leg 1, USD
            Note over Ledger: DR user USD available 100.00<br/>CR treasury USD 100.00
            Ledger->>PG: (see diagram 1)

            FX->>Ledger: postEntry(fx_convert_in) — leg 2, PKR
            Note over Ledger: DR treasury PKR gross<br/>CR user PKR available (net)<br/>CR INCOME:FEES:FX (spread)
            Ledger->>PG: (see diagram 1)

            FX-->>Web: receipt {rate, fee, netToAmount}
            Web-->>User: success receipt
            Note over Web: SSE ledger.entry.posted invalidates<br/>the wallets query — balances update<br/>with no refresh (ADR-007)
        end
    end
```

**Why two entries and not one.** Each entry balances *within a single asset*.
A single cross-asset entry could only balance by adding USD to PKR, which is
meaningless. Invariant I1 is stated per asset for exactly this reason — see
`docs/posting-schemes.md` §S3.

---

## 3. Demo funding on KYC approval (posting scheme S1)

Cross-service, event-driven, and idempotent: a user approved twice is funded
once.

Source: `services/identity-kyc` → `services/money/src/funding/funding.service.ts`.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant KYC as identity-kyc
    participant Money as money · FundingController
    participant Funding as FundingService
    participant Ledger as LedgerService
    participant PG as Postgres
    participant Relay as OutboxRelay
    participant Notify as notification service

    User->>KYC: submit KYC case
    KYC->>KYC: risk + liveness + document checks
    alt rejected
        KYC-->>User: needs attention (no funding)
    else approved
        KYC->>KYC: set tier1, emit kyc.approved
        KYC->>Money: POST /internal/funding/demo {userId}<br/>header x-internal-key
        Note over Money: internal-key guarded —<br/>never exposed through the gateway

        Money->>Funding: fund(userId)
        loop each configured grant (USD, PKR, USDT, BTC, ETH)
            Funding->>Ledger: postEntry(demo_funding, idem = demo:userId:asset)
            Note over Ledger: DR SYSTEM:DEMO_TREASURY:<asset><br/>CR LIABILITY:USER:<id>:<asset>:AVAILABLE
            alt already funded (replay)
                Ledger-->>Funding: {replayed: true} — skipped
            else first time
                Ledger->>PG: balanced entry (see diagram 1)
                Funding->>PG: INSERT wallets ON CONFLICT DO NOTHING
            end
        end

        alt at least one grant was new
            Funding->>PG: INSERT outbox('wallet.demo_funded')
            Relay->>PG: read undelivered row
            Relay->>Notify: POST /notifications/send<br/>(x-internal-key, template wallet.demo_funded)
            Notify-->>User: "Your sandbox wallets are ready"
            Relay->>PG: mark published_at
        end

        Funding-->>KYC: {funded[]}
        KYC-->>User: verification approved
    end
```

**Idempotency key design.** `demo:<userId>:<asset>` is stable across retries, so
a duplicated `kyc.approved` event, a manual replay, or a service restart mid-loop
all converge on exactly one grant per asset. Verified by
`scripts/verify-phase2-final.js` and the funding E2E.

---

## 4. International remittance (posting schemes S14 + S15)

P04 §Outputs asks for this one by name. It is the most interesting flow in M04
because it is the only one where the money sits **held** across a boundary the
platform does not control, and where one movement needs two ledger entries.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant API as payments /remit
    participant GW as RemittanceGateway
    participant Money as money service
    participant DB as payments DB
    participant Job as RemittanceJobs (15s)

    rect rgb(238, 246, 255)
        note over User,DB: Quote — a price, promised for 90 seconds
        User->>API: POST /remit/quote {corridor, sendAmount}
        API->>GW: corridor limits + fee model
        API->>Money: usdValue(sendAsset), usdValue(receiveAsset)
        note right of Money: Mid rate triangulated through USD.<br/>M02 owns valuation; the gateway<br/>owns only the corridor's spread.
        API->>DB: INSERT remittance_quotes (one row per delivery method)
        API-->>User: 3 options — fee, rate, mid rate, ETA
    end

    rect rgb(240, 250, 240)
        note over User,DB: Fund — S14 reserves the GROSS
        User->>API: POST /remit {quoteId, recipient} + Idempotency-Key
        API->>DB: quote owned? not expired? not already funded?
        note right of DB: UNIQUE(quote_id) makes<br/>"one price, one transfer" a<br/>constraint, not a check.
        API->>DB: INSERT remittances (status=funded)
        API->>Money: S14 — DR AVAILABLE, CR HELD (amount + fee)
        note right of Money: idem remit:&lt;id&gt;:fund
        API->>DB: fund_entry_id, timeline row, outbox event
        API-->>User: 201 {status: funded}
    end

    rect rgb(255, 248, 235)
        note over Job,Money: The machine — screening, then the corridor
        Job->>DB: SELECT … WHERE status IN (funded, processing) AND due
        alt name screened OR value ≥ $1,000
            Job->>DB: status = compliance_hold, no due time
            note right of DB: Stops. Only an operator's<br/>POST /internal/remit/:id/decision<br/>moves it — that is the point<br/>of the state.
        else clear
            Job->>DB: status = processing ("Sent to partner")
        end

        alt partner delivers
            Job->>Money: S15 leg 1 — DR HELD, CR CLEARING + FEES (send asset)
            Job->>Money: S15 leg 2 — DR CLEARING, CR wallet or REMIT_PAYABLE (receive asset)
            note right of Money: Two entries because I1 is<br/>per-asset. Neither leg could<br/>balance across the pair.
            Job->>DB: status = delivered, both entry ids, partner ref
        else partner unreachable
            Job->>DB: attempts += 1, due in 30s × 2^n
            note right of DB: Bounded. A transfer that retries<br/>forever is money frozen behind<br/>an outage nobody is watching.
        else partner rejects, or retries exhausted
            Job->>Money: S5 release — DR HELD, CR AVAILABLE (the GROSS)
            note right of Money: idem remit:&lt;id&gt;:refund.<br/>The fee comes back too: it buys<br/>delivery, and none happened.
            Job->>DB: status = refunded, reason
        end
    end

    Job->>DB: outbox remittance.status_changed
    DB->>User: notification + receipt (delivered only)
```

**Why the fee is held with the amount.** Reserving only the send amount would
leave the fee spendable, and a refund would then be short by exactly the fee —
the sender would be charged for a delivery that did not happen and would have to
notice it themselves.

**Why delivery is a job and not part of the request.** A corridor takes minutes
to days. Splitting reservation from delivery is what makes S14 and S15 separate
schemes rather than one entry, and it is why the tracking screen has something
to show.

---

## 5. Mass payout batch (no new scheme — S2 or S6/S7 per item)

The third diagram P04 §Outputs asks for by name, and the one where the
interesting thing is what is **absent**: the batch never touches the ledger.

```mermaid
sequenceDiagram
    autonumber
    actor User
    actor Approver
    participant API as payments /payouts
    participant Profile as user-profile
    participant DB as payments DB
    participant Job as PayoutsJobs (2s)
    participant P2P as P2pService / TransfersService
    participant Money as money service

    rect rgb(238, 246, 255)
        note over User,DB: Intake — validate before anybody is paid
        User->>API: POST /payouts/batches/csv {csv, mapping} + Idempotency-Key
        API->>API: parse (RFC 4180) + validate rows
        note right of API: Amount scale, duplicate destinations,<br/>≤10k rows. Each rejection carries the<br/>uploader's own line number.
        API->>Profile: POST internal/profile/resolve-many {10k handles}
        note right of Profile: One call, three IN queries.<br/>Ten thousand single lookups is the<br/>difference between seconds and minutes.
        API->>DB: INSERT payout_batches + payout_items (500 at a time)
        note right of DB: Key per item: payout:&lt;batchId&gt;:&lt;rowNumber&gt;<br/>Derived from the row, never generated.
        API-->>User: 201 {itemCount, rejected[], status}
    end

    opt requireApproval
        rect rgb(255, 248, 235)
            note over User,Approver: Dual approval — the batch stops here
            API->>DB: status = awaiting_approval
            DB-->>User: notification "will not be sent until approved"
            Approver->>API: POST /payouts/batches/:id/approve
            API->>API: approver ≠ creator (service *and* CHECK constraint)
            API->>DB: status = queued, approved_by
        end
    end

    rect rgb(240, 250, 240)
        note over Job,Money: Execution — one chunk at a time
        loop every 2s while queued
            Job->>DB: claim ≤50 pending items
            alt wallet recipient
                Job->>P2P: sendResolved(kind='payout')
                P2P->>Money: S2 — DR sender:AVAILABLE → CR recipient:AVAILABLE
                Job->>DB: item paid, entry_id, payment_id
            else IBAN recipient
                Job->>P2P: initiate(rail='instant')
                P2P->>Money: S6 — DR AVAILABLE → CR HELD
                Job->>DB: item stays **pending**, carries transfer_id
                note right of DB: Not paid yet. The money is held,<br/>not delivered — payout_paid_has_entry<br/>refuses a paid row with no entry.
                Job->>DB: later: rail settled (S7) → item paid, entry_id
            else it cannot be paid
                Job->>DB: item failed, error, **entry_id NULL**
                note right of DB: §3d — a failure posts nothing.<br/>A zero-amount entry would violate I2.
            end
            Job->>DB: counters += 1, in the same transaction as the item
        end
        Job->>DB: nothing pending → status = completed
        DB-->>User: "8,950 of 9,000 sent. 50 could not be sent."
    end

    User->>API: GET /payouts/batches/:id/reconciliation
    API->>DB: read items
    API-->>User: CSV — every paid row names a ledger entry
```

**What the batch never does.** There is no arrow from the batch to the ledger,
and no entry id anywhere on `payout_batches`. Debiting the total up front would
mean holding money for payments that will never happen and unwinding a fraction
of a single append-only entry — see
[ADR-011](./decisions/ADR-011-payout-batching.md).

**Why the reconciliation report is worth having.** It is built from the items'
own entry ids, so every `paid` line can be checked against `money.journal_entries`.
A report generated from the batch's own counters would be arithmetic on one
source, dressed as verification.

---

## Cross-references

| Topic | Document |
|---|---|
| Invariants I1–I7, schemes S1–S5 with worked numbers | `docs/posting-schemes.md` |
| Account catalogue, ERD, balance-derivation SQL | `docs/chart-of-accounts.md` |
| Isolation level and hot-account locking | `docs/decisions/ADR-005-isolation-and-hot-account-strategy.md` |
| Money representation (minor units, no floats) | `docs/decisions/ADR-006-money-representation-minor-units.md` |
| Live balance transport (SSE vs WebSocket) | `docs/decisions/ADR-007-live-balance-transport.md` |
