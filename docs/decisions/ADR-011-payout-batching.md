# ADR-011 — A payout batch is a scheduling construct, not a payment

**Status:** Accepted (P4.7, M04)
**Supersedes:** nothing. **Related:** ADR-009 (payments owns policy, ledger owns
money), ADR-010 (outbound limits, single source), posting-schemes §3d.

> **On the number.** P04 §Outputs asks for "ADR-008 (payout batching)". ADR-008
> is `bank-rail-simulation-model`, allocated in Phase 3, and ADR-010 went to
> outbound limits in P4.3. The roadmap phase plans number ADRs by *intent* and were
> written before anything was allocated; this project numbers by what is free.
> The deviation was recorded in `known-gaps.md` before M04 began, precisely so
> this would not be discovered at the P4.12 gate.

## Context

M04 asks for mass payouts: a CSV or API upload of up to 10,000 recipients,
validated, confirmed, executed with per-item idempotency, and reconciled with
per-item status. The obvious question is what a *batch* is to the ledger.

The tempting answer is that a batch is a big payment — debit the sender once for
the total, credit each recipient, and net it out. It produces tidy books, one
entry per batch, and a single number to reconcile.

## Decision

**A batch posts nothing. Each item is an ordinary payment.**

An item to a FinFusion wallet is S2 — the same scheme a person tapping *Send*
produces. An item to an IBAN is S6 then S7 — the same bank rail. The batch owns
no ledger account, holds no money, and has no entry id anywhere in its schema.

Concretely, `PayoutsService` calls `P2pService.sendResolved` and
`TransfersService.initiate` rather than posting to the ledger itself.

### Why

**Reconciliation has to be checkable against something other than itself.** The
report is built from the items' own entry ids, so every `paid` row names a ledger
entry a person can go and look at. A batch-level posting would create a second
account of the same money, and reconciling a batch against its own summary
proves nothing — it is arithmetic on one source, dressed as verification.

**A batch is not atomic and pretending otherwise is worse.** Ten thousand
payments to ten thousand people will partially fail: an account closed last
week, a tier limit reached at row 4,000, a bank that returns one transfer.
Debiting the total up front means holding money for payments that will never
happen and unwinding a fraction of a single entry — which the ledger cannot do,
because entries are append-only (I6). The alternative is a compensating entry
per failure, which is the same number of postings with worse names.

**Everything downstream already works.** Because an item is an ordinary payment,
it appears in the activity feed, counts against ADR-010's outbound limits,
produces a receipt, and is visible to fraud scoring — with no code in the payout
service to arrange any of it. A batch-level posting would have required each of
those to learn about a new kind of movement.

**One scheme, not two, for the same movement.** Paying somebody 250.00 by hand
and paying them 250.00 in a batch are the same movement. §3d makes the same
argument for auto-pay reusing S10: the thing that differs is *why it happened*,
and that belongs on the event and the row, not in the ledger.

## Consequences

### Idempotency is per item, and derived

The key is `payout:<batchId>:<rowNumber>` — from the uploaded row, never
generated. Three properties follow, and they are the reason the feature is safe
to offer at all:

- Re-running a partially failed batch retries only what did not post.
- Re-uploading the same file cannot pay anybody twice.
- A retry of an item that *did* post despite appearing to fail replays the
  original payment rather than making a second one.

`row_number` is therefore load-bearing data, not presentation. It is also what a
validation error points at, so the uploader can open their own file at that line.

### The payout tables are excluded from `outbound_usd`

An item becomes a row in `payments` or `transfers`, both of which ADR-010's view
already counts. Counting the items too would double every payout; counting the
batch would additionally charge the sender for rows that failed. Both exclusions
are declared with reasons in `outbound-usd.int.spec.ts`, where the gate forces
them to be stated rather than assumed.

The consequence is that **limits apply per item as the run proceeds**. A batch
that crosses a tier limit stops paying and reports partial completion. That is
correct — the limit is about how much leaves in a day, not about who authorised
it — and it is exactly what the reconciliation report exists to explain.

### Authorisation is per batch; execution is per item

P04 §Security asks for step-up and optional dual approval. Both are checked once,
when the batch is confirmed, because the batch is what a human looked at. Asking
for step-up per item would mean 500 prompts for one payroll run, and the
first-time-recipient rule applied per row would block every new joiner.

Items therefore execute with `hasStepUp: true` inherited from the batch. Dual
approval is enforced in the database as well as the service —
`payout_approver_is_not_the_creator` — because a control that lives only in a
service is one endpoint away from being bypassed.

### A bank item is not paid when it is sent

`initiate` posts S6: the money is *held*, not delivered. The item stays `pending`
carrying its transfer id, and is marked `paid` only when the rail settles and
`settle_entry_id` exists. The schema enforces this (`payout_paid_has_entry`), so
a report cannot contain a `paid` row with nothing behind it.

### A failed item posts nothing

Per §3d. Not a zero-amount entry recording the attempt — that violates I2 and
would put failures in a record of money that moved. `payout.item.completed`
carries a nullable `entryId` for the same reason, and
`payout_failed_has_no_entry` enforces it.

### Partial rejection is a 201; total rejection is a 422

M04 §APIs asks for "422 validation w/ per-row payout details", and the two cases
are genuinely different.

A batch with three bad rows out of ten thousand is **created**, answers 201, and
carries the rejected rows in `rejected[]`. Returning 422 there would discard
9,997 valid payments over three typos — the opposite of what partial-failure
handling is for.

A batch where *nothing* survives validation is a **422** with the same per-row
details, and no batch is created. The first implementation created it with a
status of `invalid` and answered 201, which tells a client something was created
when nothing was and leaves a row in the batch list that can never act. That
status is now unreachable; it is retained in the Postgres enum only because
dropping an enum value means recreating the type.

The details carry `row`, `field` and `value`, capped at the first hundred. A
10,000-row file of nothing but errors would otherwise return an error body
larger than the upload, and the first hundred are enough to see the pattern —
the total is in the message.

## What this costs, stated plainly

**Ten thousand ledger entries instead of one.** A 10,000-row batch writes 10,000
journal entries. That is the price of the properties above, and it is the right
trade at this scale — but it is a real cost and a future module moving millions
of items would need netting, at which point this ADR should be revisited rather
than quietly worked around.

**Bulk resolution is an enumeration surface.** Validating a batch answers "does
this handle exist?" for up to 10,000 handles at once, which is a better lookup
oracle than the single-handle endpoint the platform deliberately throttles. It is
mitigated rather than eliminated: `resolve-many` is internal-only and has no
gateway prefix, batch creation is throttled to 10 per minute, and each batch is
capped at 10,000 rows. This is inherent to any mass-payout feature — the product
has to tell an uploader which rows will not pay — and it is recorded here as a
known, bounded exposure rather than left for somebody to find.

**CSV output is an attack surface on the reader.** The reconciliation report is
opened in Excel by a finance team, and it contains strings an uploader chose. A
field beginning `=`, `+`, `-` or `@` is executed as a formula, so `writeCsv`
prefixes those with a quote. The defence lives in the writer rather than at
intake, because the data is legitimate — `-50` is a real value — and it is only
dangerous at the moment it is rendered.
