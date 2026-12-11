# Payments I — sequence diagrams (M03 §12)

Two flows that M02's diagrams do not cover: the **P2P send** (how a payment
composed in one service reaches the ledger in another), and the **wire
lifecycle** (the only movement in the system that is asynchronous and can be
undone). The scheduled-payment diagram arrives with P3.7.

Traced against the real code; file references are given so each diagram can be
re-checked as the code moves.

Conventions: `alt` = branch, `rect` = database transaction, `Note` = an
invariant that must hold at that point.

---

## 1. P2P send

Source: `services/payments/src/p2p/p2p.service.ts` (`send` → `sendResolved`).

The ordering is the design. The intent row is written **before** the ledger call
and marked settled only after it returns, so a crash in between leaves a
question the retry path can answer rather than money moved with no record of
why.

```mermaid
sequenceDiagram
    autonumber
    actor U as Sender
    participant GW as API gateway
    participant P as payments
    participant PR as user-profile
    participant M as money (ledger)

    U->>GW: POST /payments/p2p<br/>Idempotency-Key: k
    GW->>P: forward

    P->>PR: GET /internal/profile/resolve?handle=@ayesha
    PR-->>P: { userId, displayName }
    Note over P,PR: Resolution is never cached — a cached<br/>answer is stale exactly when a tag<br/>changes hands.

    P->>M: GET /internal/assets (cached for process life)
    M-->>P: scales

    P->>P: amountMinor = toMinor(amount, scale)

    alt key already used by this sender
        P->>P: compare request fingerprint
        alt fingerprint differs
            P-->>U: 409 idempotency_conflict
        else settled or failed
            P-->>U: original payment, replayed: true
        else left pending by an earlier attempt
            P->>M: re-post with key p2p:&lt;paymentId&gt;
            Note over P,M: The ledger returns the original entry.<br/>Resuming, not re-sending.
        end
    end

    P->>M: GET /internal/fx/usd-value (cached 30s)
    M-->>P: usdMinor
    P->>P: tier limits · rolling 24h/30d · hourly velocity
    Note over P: Limits before step-up. Asking for a TOTP<br/>and *then* refusing teaches the reflex<br/>phishing exploits.

    alt over a limit
        P-->>U: 422 limit_exceeded
    else large, or first payment to this recipient
        P-->>U: 403 step_up_required
    end

    rect rgb(238, 245, 255)
        P->>P: INSERT payments (status = pending)
        P->>P: INSERT payment_status_history (→ pending)
    end

    P->>M: POST /internal/ledger/entries (S2)<br/>Idempotency-Key: p2p:&lt;paymentId&gt;

    alt insufficient funds (422)
        P->>P: status = failed + reason
        P-->>U: 422 insufficient_funds
    else ledger unreachable
        Note over P: Row stays `pending`. The money may or<br/>may not have moved; guessing "failed"<br/>would be a lie the user acts on.
        P-->>U: 503
    else posted
        M-->>P: { entryId }
        rect rgb(238, 245, 255)
            P->>P: status = settled, entry_id = entryId
            P->>P: INSERT payment_status_history (→ settled)
            P->>P: INSERT outbox (pay.p2p.sent)
        end
        Note over P: Event and state change share one<br/>transaction — an event that escapes<br/>without its payment is the failure the<br/>outbox exists to prevent.
        P-->>U: 201 settled
    end
```

---

## 2. Wire lifecycle

Source: `services/payments/src/transfers/transfers.service.ts`
(`initiate` → `advance` → `settle` | `releaseHold`), with the rail modelled in
`src/bankrail/rail.gateway.ts`. See ADR-008.

The only movement in the system that is asynchronous **and** reversible. Both
rails post the same schemes; instant simply has no `processing` stage.

```mermaid
sequenceDiagram
    autonumber
    actor U as Sender
    participant P as payments
    participant R as BankRailGateway
    participant M as money (ledger)
    participant J as rail advancer

    U->>P: POST /transfers/bank/title-fetch { iban }
    P->>R: fetchTitle(iban)
    R-->>P: { title, bankName }
    P-->>U: "Ayesha Khan · Habib Bank"
    Note over U,R: Stable per account. A name that changed<br/>between here and the send would confirm<br/>nothing.

    U->>P: POST /transfers/bank<br/>{ iban, rail, amount, confirmedTitle }<br/>Idempotency-Key: k

    P->>R: fetchTitle(iban) again
    alt confirmedTitle no longer matches
        P-->>U: 409 title_mismatch
        Note over P: Without this re-check, title fetch is<br/>decorative: a client could show one name<br/>and submit a different account.
    end
    alt IBAN belongs to FinFusion
        P-->>U: 400 use_p2p_instead
    end

    P->>P: tier limits · velocity · step-up · rail cap
    P->>P: INSERT transfers (status = initiated)

    P->>M: S6 — hold the GROSS (amount + fee)<br/>key bank-transfer:&lt;id&gt;:init
    Note over P,M: Gross, not amount. Otherwise the user<br/>could spend the remainder and leave<br/>nothing to charge the fee against.
    M-->>P: { entryId }
    P->>P: INSERT transfer_status_history (→ initiated)
    P->>P: INSERT outbox (transfer.bank.initiated)
    P-->>U: 201 initiated

    loop until terminal
        J->>P: advanceDue()
        P->>R: outcomeFor(beneficiaryIban)
        Note over R: Deterministic — keyed on the account,<br/>never random (ADR-008).

        alt rail rejects outright
            P->>M: S8 — release the whole gross
            P->>P: initiated → failed
        else wire, still initiated
            P->>P: initiated → processing
        else returns
            P->>M: S8 — release the whole gross<br/>key bank-transfer:&lt;id&gt;:return
            P->>P: → returned
            Note over P,M: Fee included. A transfer that never<br/>arrived must not cost anything, which is<br/>why S7 recognises the fee, not S6.
        else settles
            P->>M: S7 — HELD → SETTLEMENT + fee to INCOME<br/>key bank-transfer:&lt;id&gt;:settle
            P->>P: → settled
            P->>P: INSERT rail_reconciliation
        end

        rect rgb(238, 245, 255)
            P->>P: UPDATE transfers SET status = to<br/>WHERE id = ? AND status = from
            P->>P: INSERT transfer_status_history
            P->>P: INSERT outbox (transfer.bank.status_changed)
        end
        Note over P: Guarded on `from`. A duplicate callback,<br/>a retried queue message and two workers<br/>polling at once all converge on one<br/>transition — the losers match zero rows.
    end
```

### The states

```mermaid
stateDiagram-v2
    [*] --> initiated : S6 posted (gross held)
    initiated --> processing : wire accepted by rail
    initiated --> failed : rail rejected · S8 releases
    initiated --> settled : instant · S7
    initiated --> returned : S8 releases
    processing --> settled : S7 (fee recognised here)
    processing --> returned : S8 releases the whole gross
    settled --> [*]
    returned --> [*]
    failed --> [*]
```

`settled`, `returned` and `failed` are terminal. `next_advance_at` is cleared on
entry to any of them, so the advancer never looks at the row again.

---

## 3. Scheduled payment (exactly-once)

M03 §1 asks for "recurring & future-dated payments"; the hard part is not the
calendar, it is running an occurrence exactly once when several instances are
awake and nobody is watching.

```mermaid
sequenceDiagram
    autonumber
    participant T as Timer (every instance)
    participant P as payments
    participant DB as Postgres
    participant M as money
    participant N as notification

    T->>P: tick()
    P->>DB: SELECT pg_try_advisory_lock(0xf1f05307)
    alt not the leader
        DB-->>P: false
        Note over P: Returns. This is an optimisation:<br/>it stops N instances doing the same<br/>queries, not the safety property.
    else leader
        DB-->>P: true
        P->>DB: SELECT * FROM scheduled_payments<br/>WHERE status='active' AND next_run_at <= now()

        loop each due schedule
            rect rgb(255, 244, 230)
                P->>DB: INSERT scheduled_runs (schedule_id, occurrence)
                Note over DB: UNIQUE (schedule_id, occurrence).<br/>THIS is exactly-once. A second executor<br/>racing the same occurrence gets a<br/>constraint violation and gives up.
            end

            P->>DB: UPDATE scheduled_payments SET next_run_at = <next><br/>WHERE id = ? AND next_run_at = <the value advanced from>
            Note over P,DB: Advanced *before* paying, so a slow or<br/>failing payment cannot make the next tick<br/>pick the same occurrence again. The guard<br/>on the old value stops two executors both<br/>advancing and skipping one between them.

            P->>M: POST /internal/ledger/entries (S2)<br/>Idempotency-Key: schedule:<id>:<occurrence>
            Note over M: Second, independent guard. Even if the<br/>run table were bypassed entirely, this key<br/>cannot post twice.

            alt posted
                M-->>P: 201 entryId
                P->>DB: run → succeeded · occurrences + 1<br/>INSERT outbox (pay.scheduled.executed)
            else ledger refused
                M-->>P: 4xx / 5xx
                P->>DB: attempts + 1 · next_attempt_at = now + base·2^(n-1)
                Note over P: Retried until SCHEDULE_MAX_ATTEMPTS.<br/>After that the run is `failed`, and after<br/>SCHEDULE_PAUSE_AFTER_FAILURES consecutive<br/>failed occurrences the schedule is paused —<br/>a standing order against an account that<br/>cannot pay should stop and say so.
                P->>DB: INSERT outbox (pay.scheduled.failed)
            end
        end
        P->>DB: SELECT pg_advisory_unlock(...)
    end

    P->>N: relay → "Rent: 1200.00 USD sent"<br/>or "Rent did not go out"
```

### Why the occurrence key is truncated to the minute

`occurrenceKey()` floors the instant to the minute before formatting it. Two
recomputations of the same run that differ by milliseconds — one from the
schedule row, one from a recovery path — would otherwise mint two different keys
for one payment, and the unique index would happily accept both.

### What counts as an occurrence

`maxOccurrences` is measured against **claimed runs**, not successful ones.
Counting successes would make the end date move whenever a month failed, so
"twelve monthly instalments" could quietly run into January. It also cannot be
read from the `occurrences` column at advance time: that column is incremented
after the payment returns, and the advance happens before it.

---

## 4. Receipt generation (asynchronous)

M03 §13 budgets "P2P confirm <200 ms; receipt PDF async". The shape below follows
entirely from the second half of that sentence.

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant P as payments
    participant DB as Postgres
    participant R as OutboxRelay
    participant W as Receipt worker
    participant S as MinIO

    U->>P: POST /payments/p2p
    P->>DB: payment settled + outbox(pay.p2p.sent)
    P-->>U: 201 — done, in well under the budget
    Note over P,U: Object storage is never on this path. A slow<br/>or down MinIO must not fail a payment that<br/>the ledger has already committed.

    R->>DB: drain outbox
    rect rgb(240, 248, 240)
        R->>DB: INSERT receipts (payment, id, sender) ON CONFLICT DO NOTHING
        R->>DB: INSERT receipts (payment, id, recipient) ON CONFLICT DO NOTHING
    end
    Note over R,DB: One row per *party*. The same payment is<br/>"sent" to one and "received" by the other, so<br/>a single shared PDF would be wrong for one<br/>of its two readers.<br/><br/>ON CONFLICT because the relay retries whole<br/>rows: a failed notification must not mint a<br/>second document.

    loop every RECEIPT_TICK_MS, one leader
        W->>DB: SELECT pending WHERE next_attempt_at <= now()
        W->>DB: read the movement through the activity feed
        W->>W: render PDF (no dependencies, standard-14 fonts)
        W->>S: PUT receipts/<userId>/<subjectId>.pdf
        alt stored
            W->>DB: status=ready, storage_key, sha256, bytes
        else failed
            W->>DB: attempts+1, next_attempt_at = now + base·2^(n-1)
            Note over W,DB: After RECEIPT_MAX_ATTEMPTS the row is<br/>`failed`, so the API can stop a client<br/>polling for something that is never coming.
        end
    end

    U->>P: GET /activity/:id/receipt
    alt ready
        P->>S: GET the object
        P-->>U: 200 application/pdf + x-receipt-sha256
    else still queued
        P-->>U: 202 { status: pending }
    else permanently failed
        P-->>U: 409 { status: failed }
    end
```

### Why three response codes and not two

`202` is the one that earns its place. Generation is asynchronous *by design*, so
"not yet" is a normal state rather than an error — answering `404` would tell a
client to stop asking for a document that is thirty seconds away. And `409` for a
permanent failure stops the opposite problem: a client politely polling forever
for something that will never arrive.

### Access is checked once, not twice

`GET /activity/:id/receipt` resolves the movement through the same feed query
that backs `GET /activity/:id`, and only then looks for the file. One access rule
for the movement and its receipt, rather than two that can drift apart — and the
drift would be silent, because a receipt with a wrong rule still downloads fine
for its owner.

---

## Cross-references

| Topic | Document |
|---|---|
| Schemes S6–S9 with worked numbers | `docs/posting-schemes.md` §3b |
| Why the simulator is shaped this way | `docs/decisions/ADR-008-bank-rail-simulation-model.md` |
| Why payments composes and money posts | `docs/decisions/ADR-009-payments-owns-policy-ledger-owns-money.md` |
| Posting, convert and demo funding | `docs/sequence-diagrams.md` |
| Next-run rules, DST and month-end | `services/payments/src/schedules/recurrence.ts` |
| Event payload contracts | `packages/events/src/contracts.ts` |
