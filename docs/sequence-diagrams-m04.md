# Payments II — sequence diagrams (M04 / P04 §Docs)

P04 asks for three: **bill pay**, **remittance**, and **payout batch**. All three
are here.

> **The bill flow was drawn while P4.3 was written; the other two were not.**
> This preamble said "remittance arrives with P4.6 and the payout batch with
> P4.7" — both chunks shipped, and neither diagram did. It went unnoticed until
> the P4.11 audit read P04's Definition of Done line by line, four chunks later.
>
> Worth leaving in rather than editing out. A plan written into a document is a
> promise the document then has to keep, and nothing was checking this one: the
> file said what would happen and no gate ever asked whether it had. That is the
> same fault as a stale `known-gaps.md` entry, pointed at the future instead of
> the past.

Traced against the real code, with file references so each diagram can be
re-checked as the code moves.

Conventions: `alt` = branch, `rect` = database transaction, `Note` = an
invariant that must hold at that point.

---

## 1. Bill fetch → pay

Source: `services/payments/src/bills/bills.service.ts` (`fetch`, `pay`,
`settle`) and `bills/biller.gateway.ts`.

Two things distinguish this from the P2P send. A row exists from the **lookup**,
not from the payment — so a mistyped reference and an abandoned bill are both
visible. And the payment **re-reads the bill** before charging it, because the
snapshot on screen may be a billing period old.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant GW as API gateway
    participant P as payments
    participant B as BillerGateway<br/>(simulator)
    participant R as RiskService
    participant M as money (ledger)

    rect rgb(245,245,245)
    Note over U,B: Fetch — a lookup, not a payment
    U->>GW: POST /bills/fetch<br/>{ billerId, reference }
    GW->>P: forward
    P->>B: fetch(billerId, reference, now)
    alt reference ends 7777
        B-->>P: BillerOutageError
        P-->>U: 503 biller_unavailable
    else reference ends 9999
        B-->>P: BillerNotFoundError
        P-->>U: 404 not_found_at_biller
    else
        B-->>P: { customerName, period, amount,<br/>surcharge, dueDate, alreadyPaid }
    end
    Note over P,B: Derived from sha256(billerId:reference:period).<br/>Same reference, same bill, every machine.

    P->>P: key = fetch:<biller>:<reference>:<period>
    P->>P: existing row for this key?
    alt already fetched this period
        P-->>U: 200 the same bill (no second row)
    else new period
        P->>P: mark earlier unpaid periods `expired`
        P->>P: INSERT bills (status=fetched,<br/>counterparty_id = hash(biller,reference))
        P->>P: INSERT outbox bill.fetched
    end
    end

    rect rgb(245,245,245)
    Note over U,M: Pay — re-verify, gate, post
    U->>GW: POST /bills/:id/pay
    GW->>P: forward
    P->>P: row belongs to caller? else 404
    P->>B: fetch(billerId, reference, now)
    alt biller says already settled
        P->>P: status = failed (terminal)
        P-->>U: 422 already_paid
    else period or amount moved
        P->>P: status = expired
        P-->>U: 409 bill_changed
        Note over P: Charging the snapshot takes money for a bill<br/>that no longer exists; charging the fresh<br/>figure charges something never shown.
    end

    P->>P: fee = feeFromBps(amount + surcharge, BILL_FEE_BPS)
    P->>R: assess(gross, counterparty = hash(biller, reference))
    alt tier / velocity limit exceeded
        R-->>U: 422 limit_exceeded
    else this reference never paid before
        R-->>U: 403 step_up_required
        Note over R: Keyed on biller AND reference: a new consumer<br/>number asks, next month's bill does not.
    end
    R-->>P: { usdMinor }

    P->>M: POST /internal/ledger/entries<br/>Idempotency-Key: bill:<billId>
    Note over P,M: S10 — DR user AVAILABLE (gross),<br/>CR SETTLEMENT:BILLER, CR FEES:BILL
    alt insufficient funds
        M-->>P: 422
        P->>P: history note; status stays `fetched`
        P-->>U: 422 — top up and pay again
        Note over P: A bill is still owed after a failed attempt.<br/>`failed` is reserved for the biller refusing it.
    else ledger unreachable
        M-->>P: 5xx
        P-->>U: error; status stays `fetched`
        Note over P: The money may or may not have moved.<br/>Paying again replays the same ledger key.
    else posted
        M-->>P: { entryId }
    end

    rect rgb(230,240,255)
    Note over P: one transaction
    P->>P: UPDATE bills → paid, entryId, fee, usd_minor
    P->>P: INSERT bill_status_history
    P->>P: INSERT outbox bill.paid
    end
    P-->>U: 200 { status: paid, entryId, total }
    end
```

### Why `usd_minor` is written in that last transaction

It is what makes the bill count toward the tier limits, through the
`payments.outbound_usd` view (ADR-010). A row that says `paid` with a zero USD
value is a payment the daily cap cannot see — which is precisely the gap that
ADR exists to close, so the write belongs in the same statement as the status
change rather than anywhere it could be skipped.

### What is deliberately *not* in this diagram

**Auto-pay.** It reuses this exact path (P4.4), differing only in that the
`bill.paid` event carries an `autopayRuleId` and no person is present to satisfy
step-up. Drawing it separately would imply a second implementation.

**Receipt and notification.** Both hang off `bill.paid` through the outbox
relay, asynchronously, on exactly the loop `docs/sequence-diagrams-m03.md`
already draws: the relay queues a `bill` receipt for the payer — one copy, since
the other party is a utility company with no wallet — and sends the `bill.paid`
notification. `bill.fetched` is published for consumers but deliberately
triggers neither.

---

## 2. Remittance: quote → fund → advance → deliver *or* refund

Source: `services/payments/src/remittance/remittance.service.ts` (`quote`,
`send`, `advanceDue`, `advance`, `deliver`, `refund`) and
`remittance/remittance.gateway.ts`.

Three things distinguish this from every other money-mover in M04.

**The price is agreed before the money moves.** `POST /remit/quote` writes a row
with an expiry and a held rate; `POST /remit` consumes exactly one quote,
enforced by `remittances_quote_uq`. So the rate a person tapped Send on is the
rate they get, and it is the database that says so rather than a comment.

**The sender's money leaves immediately; the recipient's arrives later.** The
funds are *held* at `send`, not at delivery. A transfer therefore has a window in
which the money is neither in the sender's wallet nor with the recipient — which
is what `compliance_hold` and `refunded` exist to resolve, and why the refund
posts a release rather than a reversal.

**Nothing about the outcome is decided by the request.** `send` returns
`funded`. A scheduled pass (`advanceDue`) walks the corridor's stages, and the
partner simulator decides at each one. That is the honest shape: a real corridor
answers on its own clock.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant GW as API gateway
    participant P as payments
    participant RG as RemittanceGateway<br/>(corridor simulator)
    participant R as RiskService
    participant M as money (ledger)
    participant W as advanceDue<br/>(scheduled)

    rect rgb(245,245,245)
    Note over U,RG: Quote — a held price, one per transfer
    U->>GW: POST /remit/quote<br/>{ corridorId, sendAmount }
    GW->>P: forward
    P->>RG: price(corridor, amount) for every delivery method
    RG-->>P: [{ delivery, fee, rate, midRate,<br/>spreadBps, estimatedMinutes, available }]
    P->>P: INSERT remittance_quotes (expiresAt)
    P-->>U: 200 { options[] }
    Note over U,P: The mid-market rate is returned beside the offered one.<br/>The spread is the product's price; hiding it is the habit<br/>this app is built not to copy.
    end

    rect rgb(245,245,245)
    Note over U,M: Send — the quote is consumed and the money is held
    U->>GW: POST /remit<br/>{ quoteId, recipientName, recipientDetail }<br/>idempotency-key
    GW->>P: forward
    P->>P: load quote; expired?
    alt quote lapsed
        P-->>U: 409 quote_expired
    end
    P->>R: assess(kind=remittance, tier, hasStepUp, usdMinor)
    alt over limit / step-up required
        R-->>P: refuse
        P-->>U: 403 step_up_required · 422 limit_exceeded
    end
    P->>M: hold(sendMinor + feeMinor)<br/>idem `remit:<id>:hold`
    M-->>P: entryId
    P->>P: INSERT remittances (status=funded,<br/>quoteId UNIQUE, nextAdvanceAt = now)
    Note over P: `remittances_quote_uq` makes "one transfer per quote"<br/>a constraint. A replayed request finds the row by<br/>idempotency key and returns it — never a second transfer.
    P->>P: INSERT outbox remittance.status.changed
    P-->>U: 201 { id, status: funded, stages[] }
    end

    rect rgb(245,245,245)
    Note over W,M: Advance — the corridor decides, on its own clock
    W->>P: advanceDue(now)
    loop each due transfer
        P->>RG: complianceHold(recipientName, usdMinor)?
        alt held
            RG-->>P: reason
            P->>P: moveTo(compliance_hold, stage 'Compliance checks')
            Note over P,U: A state, not a flavour of processing.<br/>The sender is told, and cannot clear it themselves —<br/>a hold the subject can lift is not a control.
        else declined by partner
            P->>P: refund("The corridor partner declined this transfer.")
        else unreachable
            P->>P: refund("...could not be reached. Your money is back.")
        else proceed
            P->>P: moveTo(next stage from corridor.stages[])
        end
    end
    end

    rect rgb(230,240,255)
    Note over P,M: Deliver — one transaction
    P->>M: settle the held funds<br/>idem `remit:<id>:settle`
    P->>P: UPDATE remittances → delivered, deliveredAt, partnerRef
    P->>P: INSERT remittance_timeline (toStatus=delivered, stage)
    P->>P: INSERT outbox remittance.status.changed
    end

    rect rgb(255,240,240)
    Note over P,M: Refund — also one transaction, and a release not a reversal
    P->>M: release(sendMinor + feeMinor)<br/>idem `remit:<id>:refund`
    P->>P: UPDATE remittances → refunded, refundEntryId, failureReason
    P->>P: INSERT remittance_timeline (toStatus=refunded, reason)
    P->>P: INSERT outbox remittance.status.changed
    end
```

### `timeline[].stage` is not `timeline[].status`

Each timeline row carries both, and they are different vocabularies. `status` is
the `remittance_status` enum — `funded`, `processing`, `delivered`. `stage` is
the **corridor's own wording**, and it is what `stages[]` contains: "Funded",
"Compliance checks", "Sent to partner", "With the receiving bank", "Paid out".

A client drawing the tracker joins on `stage`. Joining on `status` compares
`'funded'` to `'Funded'`, matches nothing, and renders every step as
not-yet-reached — on the one screen whose entire job is saying which step you are
on. Mobile screen 33 nearly shipped that way in P4.11, because the generated Dart
model had silently dropped `stage`; `scripts/gen-dart-models.mjs` now refuses the
name collision that caused it, and `verify_models.dart` asserts the join.

### What is deliberately *not* in this diagram

**Saved recipients.** `saveAs` writes an address-book entry as a side effect of a
send. The transfer snapshots `recipientName` and `recipientDetail` regardless —
drawn here as plain columns — because reading through to the address book would
mean renaming an entry rewrites who last year's transfers went to.

**Receipt and notification.** Both hang off `remittance.status.changed` through
the outbox relay, on the loop `docs/sequence-diagrams-m03.md` draws.

---

## 3. Payout batch: intake → approval → chunked execution → reconciliation

Source: `services/payments/src/payouts/payouts.service.ts` (`createFromCsv`,
`persist`, `decide`, `runDue`, `runChunk`, `payItem`, `markPaid`, `markFailed`,
`finish`, `reconciliation`). Design in **ADR-011**.

The batch is the only place in the product where one request can move money to
ten thousand people, and the whole design follows from two consequences of that.

**A batch must never be all-or-nothing.** One bad row in ten thousand cannot
discard the other 9,999, and a crash at row 9,000 cannot lose the fact that 8,999
were paid. So execution is chunked and **each chunk commits its own results**.

**Every item must be individually replayable.** The idempotency key is *derived*
— `payout:<batchId>:<rowNumber>` — not supplied. A retry of row 412 is the same
key whether it is the second attempt or the tenth, so the ledger refuses the
second debit itself rather than trusting the worker to remember.

```mermaid
sequenceDiagram
    autonumber
    actor O as Operator
    actor A as Approver<br/>(a different person)
    participant GW as API gateway
    participant P as payments
    participant K as identity-kyc
    participant R as RiskService
    participant M as money (ledger)
    participant W as runDue<br/>(scheduled)

    rect rgb(245,245,245)
    Note over O,P: Intake — validate every row before accepting any
    O->>GW: POST /payouts/batches/csv<br/>{ csv, mapping } idempotency-key
    GW->>P: forward
    P->>P: parse + sanitise (formula injection, BOM, CRLF)
    P->>P: validate each row: recipient resolvable,<br/>amount, asset, duplicate rows
    alt any row invalid
        P-->>O: 422 { details: [{ row, field, value, issue }, …] }
        Note over O,P: Per-row, because a spreadsheet error is fixed<br/>by row number. "Invalid CSV" is not actionable.
    else all rows valid
        P->>P: INSERT payout_batches + payout_items<br/>(status=awaiting_approval)
        P-->>O: 201 { id, rows, total }
    end
    end

    rect rgb(245,245,245)
    Note over A,P: Dual approval — and the creator is not eligible
    A->>GW: POST /payouts/batches/:id/decide<br/>{ decision, note }
    GW->>P: forward
    alt approver is the creator
        P-->>A: 403 self_approval
        Note over P: Enforced server-side. A dual control that the<br/>client enforces is a single control.
    else reject
        P->>P: UPDATE batch → cancelled (reason)
    else approve
        P->>P: UPDATE batch → queued, nextRunAt = now
    end
    end

    rect rgb(245,245,245)
    Note over W,M: Execution — a chunk at a time, each committing its own results
    W->>P: runDue()
    P->>K: tierOf(batch.userId)
    Note over P,K: Once per chunk, not per item. Passing `undefined`<br/>made RiskService read tier0 and refuse a verified<br/>business's payroll on the first rows — found by a<br/>live walk, not by the suite.
    loop PAYOUT_CHUNK_SIZE items
        P->>R: assess(kind=payout, tier, usdMinor)
        alt refused
            P->>P: markFailed(item, reason)
        else allowed
            P->>M: transfer<br/>idem `payout:<batchId>:<rowNumber>`
            alt posted
                rect rgb(230,240,255)
                Note over P: one transaction per item
                P->>P: UPDATE item → paid, entryId
                P->>P: UPDATE batch counters
                P->>P: INSERT outbox payout.item.completed
                end
            else ledger refused
                P->>P: markFailed(item, reason)
            end
        end
    end
    Note over P: The chunk's transaction ends here. A crash now loses<br/>the *next* chunk, never this one.
    end

    rect rgb(245,245,245)
    Note over P,O: Finish and reconcile
    P->>P: finish(batchId) → completed | completed_with_errors
    O->>GW: GET /payouts/batches/:id/reconciliation
    GW->>P: forward
    P-->>O: text/csv + x-payout-* headers<br/>(rows, paid, failed, total)
    Note over O,P: A CSV rather than JSON because the thing it<br/>reconciles against is a spreadsheet.
    end
```

### Why `payout.item.completed` carries major units

It did not, once. The event published `amountMinor` while every other event on
the bus published a major-unit decimal string, so a consumer that treated the
field as an amount reported a payout of 1.00 as 100.00. Fixed in P4.7 and swept
across every event in the module; **ADR-006** is the rule it broke.

### What is deliberately *not* in this diagram

**Retry of failed items.** `retryFailed` re-queues only the `failed` rows and
reuses their derived keys, so a retried row cannot become a second payment. It is
the same execution path with a narrower `WHERE`.

**Bank-rail items.** Settled by `settleBankItems` on the rail's own timing rather
than inline; the item sits `in_flight` until then, which is why `payItem` has
three outcomes and not two.
