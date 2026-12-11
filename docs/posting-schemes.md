# Posting Schemes (v1) — FinFusion Money Core

> **This is the single most important correctness document in the codebase.**
> Every value movement in FinFusion posts through the double-entry ledger using
> a template defined here. This file is **extended, never rewritten**, by each
> module (M02 → M11) and is reviewed at the end of every phase.
>
> Implemented in `services/money/src/ledger/templates.ts`, enforced by
> `services/money/src/ledger/ledger.service.ts`, tested in
> `services/money/src/ledger/__tests__/`.
>
> Flow-level views of the same rules live in
> [`docs/sequence-diagrams.md`](./sequence-diagrams.md) — posting, convert (S3)
> and demo funding (S1) drawn end to end.

## 1. Invariants (enforced at write time)

| # | Invariant | Where enforced |
|---|---|---|
| I1 | For each journal entry, `SUM(debits) == SUM(credits)` **per asset** | `LedgerService.validate()` — throws 409 |
| I2 | Every posting amount is a **positive integer in minor units** | `validate()` + DB `CHECK (amount_minor > 0)` |
| I3 | An entry has **≥ 2 postings** | `validate()` |
| I4 | A user's `AVAILABLE`/`HELD` balance can **never go negative** | `postEntry()` overdraft guard — throws 422 |
| I5 | Replaying an `Idempotency-Key` returns the **original entry**, never a second one | unique index `journal_idem_uq` + pre/post check |
| I6 | Entries and postings are **append-only** | DB triggers `journal_append_only`, `postings_append_only` |
| I7 | Globally, per asset, `SUM(DR) - SUM(CR) == 0` | `InvariantService` job (60 s) + `/health/ledger` |

**Concurrency.** `postEntry()` takes `pg_advisory_xact_lock` on every touched
account code, acquired in **sorted order** (deadlock-free). Concurrent transfers
on one hot account serialize instead of losing updates — see ADR-005.

## 2. Conventions

- **Amounts:** integer **minor units**, stored `NUMERIC(38,0)`. No floats, ever (ADR-006).
- **Account code:** `TYPE:OWNER:ASSET[:SUB]` — e.g. `LIABILITY:USER:u_123:USDT:AVAILABLE`.
- **Normal balance:** ASSET/EXPENSE increase on **DR**; LIABILITY/INCOME/EQUITY increase on **CR**.
- Increasing what we owe a user (their balance) is a **CR** to their liability account.
- Spendable = `:AVAILABLE`; reserved = `:HELD`; inbound-not-cleared = `:PENDING`.

## 3. The five fundamental schemes (M02 — implemented & tested)

Notation: `DR/CR  account  amount(asset)`.

### S1 — Demo funding (`kyc.approved` → sandbox grant), e.g. 10,000 USD
```
DR  EQUITY:SYSTEM:DEMO_TREASURY:USD          1,000,000   (cents)
CR  LIABILITY:USER:u1:USD:AVAILABLE          1,000,000
```
Idempotency key: `demo-funding:<userId>:<asset>` → a user can only ever be
granted once per asset, no matter how many times approval is signalled.

### S2 — Internal P2P transfer (u1→u2, 100 USDT, 0.1 fee)
```
DR  LIABILITY:USER:u1:USDT:AVAILABLE           100.000000
CR  LIABILITY:USER:u2:USDT:AVAILABLE            99.900000
CR  INCOME:SYSTEM:FEES:P2P:USDT                  0.100000
```

### S3 — FX conversion (100 USD → PKR) — **two balanced entries, one per asset leg**
```
# leg 1 (out)                       idem: <key>:out
DR  LIABILITY:USER:u1:USD:AVAILABLE         10,000   (cents)
CR  ASSET:SYSTEM:CLEARING:FX:USD            10,000

# leg 2 (in)                        idem: <key>:in
DR  ASSET:SYSTEM:CLEARING:FX:PKR         2,785,000   (paisa, gross)
CR  LIABILITY:USER:u1:PKR:AVAILABLE      2,771,075   (net of spread)
CR  INCOME:SYSTEM:FEES:FX:PKR               13,925   (spread, 50 bps)
```
Each leg balances **within its own asset** (I1 is per-asset, so a cross-asset
movement must be two entries). The debit leg posts first, so insufficient funds
fail (422) before any credit is created. Clearing nets to zero across the pair
over time; reconciliation asserts this (M13).

### S4 — Standalone fee charge (e.g. 1 USDT withdrawal fee)
```
DR  LIABILITY:USER:u1:USDT:AVAILABLE             1.000000
CR  INCOME:SYSTEM:FEES:WITHDRAWAL:USDT           1.000000
```

### S5 — Hold / release (reserve 50 USDT for an order, then cancel)
```
# hold
DR  LIABILITY:USER:u1:USDT:AVAILABLE            50.000000
CR  LIABILITY:USER:u1:USDT:HELD                 50.000000
# release
DR  LIABILITY:USER:u1:USDT:HELD                 50.000000
CR  LIABILITY:USER:u1:USDT:AVAILABLE            50.000000
```
Note a hold does **not** change net worth — it moves value between the user's
own sub-accounts, so the global invariant is untouched.

## 3b. Payments schemes (M03 — implemented & tested)

P2P send reuses **S2** unchanged. The bank rails and guest link payments need
four more, below.

### S6 — Bank transfer initiated (reserve the gross)

Sending 500.00 USD by wire with a 4.50 fee. The **gross** (amount + fee) is
reserved, not just the amount:

```
DR  LIABILITY:USER:u1:USD:AVAILABLE            50,450   (cents — 500.00 + 4.50)
CR  LIABILITY:USER:u1:USD:HELD                 50,450
```
Idempotency key: `bank-transfer:<transferId>:init`.

**Why hold the fee too.** If only the amount were reserved, a user could spend
their remaining balance while a wire was in flight and leave nothing to charge
the fee against at settlement — the fee would then have to fail or overdraw.
Reserving the gross makes settlement unconditional.

**Why a hold at all.** A wire is asynchronous: the rail may take minutes and can
still be returned. Between initiation and settlement the money must be neither
spendable by the user nor recognised as ours. `:HELD` is exactly that state, and
because a hold moves value between the user's own sub-accounts, net worth and
the global invariant are untouched (I7 holds throughout).

### S7 — Bank transfer settled (money leaves the platform)

```
DR  LIABILITY:USER:u1:USD:HELD                 50,450
CR  ASSET:SYSTEM:SETTLEMENT:WIRE:USD           50,000
CR  INCOME:SYSTEM:FEES:WIRE:USD                   450
```
Idempotency key: `bank-transfer:<transferId>:settle`.

The settlement account is where funds sit from the platform's point of view once
handed to the rail; reconciliation against the rail's statement happens in M13.
The fee is only recognised **here**, at settlement — never at initiation.

### S8 — Bank transfer returned (rail rejected it)

```
DR  LIABILITY:USER:u1:USD:HELD                 50,450
CR  LIABILITY:USER:u1:USD:AVAILABLE            50,450
```
Idempotency key: `bank-transfer:<transferId>:return`.

**The full gross goes back, fee included.** A transfer that never arrived must
not cost the user anything — charging a fee for a failed wire is the kind of
thing that generates complaints and, in production, regulatory attention. This
is why S7 recognises the fee rather than S6: a returned transfer simply never
reaches the point where a fee exists.

`instant` (RAAST-style) rails run S6 then S7 back-to-back rather than skipping
the hold, so both rails produce an identical audit trail and reconciliation does
not need a special case.

### S9 — Payment link paid by a guest (12.50 USD, 0.25 fee)

```
DR  ASSET:SYSTEM:CLEARING:GUEST:USD             1,250
CR  LIABILITY:USER:payee:USD:AVAILABLE          1,225
CR  INCOME:SYSTEM:FEES:LINK:USD                    25
```
Idempotency key: `link-pay:<linkId>:<paymentId>`.

A guest has no wallet to debit, so the funds enter through a clearing account
representing "money received from outside on behalf of a link". When a
**registered** user pays a link it is an ordinary **S2** transfer instead — the
guest path exists only because there is no payer account to debit.

## 3b. Two movements that deliberately did **not** get a scheme

P3.9 added a refund and a transfer cancellation. Neither is listed above as S10
or S11, and the reasoning is worth more than the entries would have been.

### Refunding a P2P payment — reuses **S2**

A refund runs the ordinary send path in the opposite direction. It is not a
reversal of the original entry, and the difference matters three times over:

1. **The money has to actually be there.** The recipient may have spent it.
   Reversing the original entry would credit the sender from a balance that no
   longer exists; sending a new payment is checked against the wallet like any
   other, and fails honestly when it cannot be covered.
2. **The trail stays append-only.** Two payments that both happened is what
   occurred. One entry amended afterwards is a claim about the past, and every
   invariant here rests on entries never changing once posted.
3. Reusing S2 means one risk gate, one idempotency path, one crash-recovery
   story — instead of a second implementation free to drift from the first.

Idempotency key: `refund:<originalPaymentId>`, **derived, never client-supplied**.
Combined with `UNIQUE (from_user_id, idempotency_key)` this makes a second refund
of the same payment impossible rather than merely rejected — a constraint doing
the work, not a read-then-write that a concurrent request could slip between.

Only the amount is returned, never the fee: the fee was the cost of sending and
never reached the recipient, so refunding it would take money from them that they
never received.

### Cancelling a bank transfer — reuses **S8**

Cancellation is only possible while a transfer is `initiated` — the hold is
posted (S6) but the rail has not accepted the instruction. From `processing`
onward an external system holds it, and this ledger declaring a return while the
rail settles is precisely the disagreement reconciliation exists to detect.

So the money comes back through **S8**, the same path a rail rejection takes,
gross including the fee — a transfer that never left must not cost anything.
There is no separate "cancelled" posting because nothing distinguishes the
movement from a return; only the *reason* recorded on the status-history row
differs.

Racing the scheduler is safe: the status transition is guarded on the `from`
value, so if the rail advances the row first the cancel finds nothing to change
and the caller is told the bank already has it.

## 3c. Payments II schemes (M04 — specified in P4.2, before any service posts)

Six new schemes, S10–S15. Written before the services exist, so the code is
implementing a decision rather than the doc describing whatever the code turned
out to do.

**That claim is now enforced, not asserted.** P4.3 added
`paymentsIiTemplates` in `@finfusion/ledger-kit` and a conformance test that
parses the worked examples below and fails if the templates post different
accounts or amounts. `verify-posting-schemes.mjs` already checked that the
arithmetic in this file balances, which would have stayed green while the code
posted somewhere else entirely — the same shape of gap as a comment claiming a
request carries an auth header it does not.

The examples write users as `u1`/`u2` and the pocket as `<pocketId>`; the test
passes those exact strings as arguments, so the generated codes are literally
equal to the ones below and no placeholder mapping can go subtly wrong.

Three M04 movements deliberately get **no** new scheme; they are in §3d with the
reasoning, on the same principle as refund reusing S2.

### S10 — Payment to an external provider (bills, top-ups, donations)

Paying a 42.50 USD electricity bill with a 0.25 platform fee:

```
DR  LIABILITY:USER:u1:USD:AVAILABLE              4,275   (cents, gross)
CR  ASSET:SYSTEM:SETTLEMENT:BILLER:USD           4,250
CR  INCOME:SYSTEM:FEES:BILL:USD                     25
```

**One scheme, not three.** A bill payment, a mobile top-up and a donation are
the same movement: the user's balance falls, a settlement account owed to an
outside party rises, and the platform keeps a fee. Only two things vary, and
both are parameters rather than structure:

| Movement | Settlement account | Fee account |
|---|---|---|
| Bill | `ASSET:SYSTEM:SETTLEMENT:BILLER:<asset>` | `INCOME:SYSTEM:FEES:BILL:<asset>` |
| Top-up | `ASSET:SYSTEM:SETTLEMENT:OPERATOR:<asset>` | `INCOME:SYSTEM:FEES:TOPUP:<asset>` |
| Donation | `ASSET:SYSTEM:SETTLEMENT:CAUSE:<asset>` | *(none — see below)* |

Writing three schemes would have produced three implementations free to drift,
and a reader comparing them would have to diff the entries to discover they are
identical. M03 learned this the expensive way in the opposite direction: refund
and cancel were nearly given schemes before it became clear they were S2 and S8.

**Donations take no fee.** Not a technical decision. Charging a platform fee on
money a person is giving away is the kind of thing that is defensible in a
spreadsheet and indefensible to the donor. If that changes it changes as
product, and the scheme already has the slot.

**The gross is debited, not the amount.** As in S6: the user's balance must
cover the bill *and* the fee, or the payment fails before anything posts.

Idempotency key: `bill:<billId>` — derived from the bill, not the request. A
biller's reference is the natural unique key for "this month's electricity", so
paying the same bill twice is refused by `UNIQUE (from_user_id, idempotency_key)`
rather than by a check that a concurrent retry could race.

### S11 — Voucher purchased and redeemed

Buying a 20.00 USD voucher, then redeeming it:

```
# purchase
DR  LIABILITY:USER:u1:USD:AVAILABLE              2,000
CR  LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:USD    2,000

# redemption (possibly by a different user)
DR  LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:USD    2,000
CR  LIABILITY:USER:u2:USD:AVAILABLE              2,000
```

**A voucher is not a payment to anyone.** No money leaves the platform at
purchase, so routing it through a settlement account as S10 does would claim an
outside party is owed when none is. What actually happens is that the platform's
obligation moves: it stops owing the buyer and starts owing whoever holds the
voucher.

`VOUCHERS_OUTSTANDING` is therefore a liability, and its balance is a real
number the business cares about — the total value of vouchers sold and not yet
redeemed. Unredeemed vouchers are money the platform is holding for someone, and
a scheme that hid them inside settlement would make that unanswerable.

The buyer and the redeemer are frequently different people (P04 §Outputs calls
out the gift case), which is exactly why the liability is on the system rather
than reserved against the buyer.

### S12 — Savings pocket deposit (manual, round-up, or auto-save)

A 0.37 round-up moving into a savings pocket:

```
DR  LIABILITY:USER:u1:USD:AVAILABLE                 37
CR  LIABILITY:USER:u1:USD:SAVINGS:<pocketId>        37
```

**This is S5's shape and earns a number anyway.** The debits and credits are
identical to a hold: the user's own money moving between their own sub-accounts,
leaving net worth untouched. What differs is not the posting but the account —
`:HELD` is transient and tied to one pending operation, whereas
`:SAVINGS:<pocketId>` is durable, user-visible as a balance, and one of many per
user.

That changes what has to be true elsewhere. Reconciliation must be able to sum a
user's pockets and agree with what the savings service reports; the round-up
interceptor must not be able to strand money in a pocket that no longer exists;
and closing a wallet has to account for pockets, not just available and held.
None of that follows from S5, so the scheme is stated separately rather than
left as a footnote on a hold.

Withdrawal is the same entry reversed. There is no fee in either direction —
charging someone to reach their own savings would make the round-up feature
quietly lossy, and a round-up that costs more than it saves is worse than no
round-up.

### S13 — Term-deposit profit accrual

Crediting 1.24 USD of simulated profit:

```
DR  EXPENSE:SYSTEM:PROFIT_PAID:USD                 124
CR  LIABILITY:USER:u1:USD:SAVINGS:<pocketId>       124
```

**This is the only M04 scheme that creates new money for a user**, so it is the
one to be most careful with. It is S1's shape — value entering from a system
account rather than moving between users — but the counterpart is an **expense**,
not equity: profit paid on deposits is a cost of running the product, and
booking it against `EQUITY:DEMO_TREASURY` would hide a recurring liability inside
the sandbox grant.

Idempotency key: `accrual:<pocketId>:<periodKey>`, where `periodKey` is the
accrual date. Bounded by construction: an accrual job that runs twice for the
same day credits once. Given the job is a timer, and P3 established what a
retrying timer does to an unguarded write, this is not optional.

**Accrual runs on the deposit's `principal`, not on its balance** — corrected in
P4.8 when the scheme met the implementation.

This paragraph originally said "the pocket balance at period start". That is the
right instinct (a deposit made today must not earn a full day) and the wrong
quantity, because a term deposit's balance *includes the profit already credited
to it*. Accruing on the balance would compound daily, and the term product does
not compound: the projection shown on screen 56 before anyone commits is
`dailyProfit × days`, computed the simple way. Accruing on the balance would
have paid slightly more than the number the user agreed to, every day, forever —
a discrepancy nobody would report and nobody could explain.

The principal is fixed at creation, so the daily figure is fixed too, and the
projection and the job are the same arithmetic by construction. A test asserts
they agree to the minor unit across a full 90-day term.

Catch-up is bounded by `SAVINGS_MAX_CATCHUP_DAYS` per pass, since each day is a
separate posting and an unbounded loop lets one dormant deposit monopolise a
worker tick. Nothing is skipped: the period key means a day deferred to the next
pass is still credited under its own date. A deposit that is *behind* is
therefore never matured — maturity takes it out of the worker's view, which
would strand the remaining days permanently.

### S14 — Remittance funded (reserve the gross in the send currency)

Sending 100.00 GBP to Pakistan with a 2.50 fee:

```
DR  LIABILITY:USER:u1:GBP:AVAILABLE             10,250   (pence, gross)
CR  LIABILITY:USER:u1:GBP:HELD                  10,250
```

Identical to S6, and for the same reason: the money is committed but has not
left, and the user must not be able to spend it while a corridor partner is
acting on the instruction. The fee is held with it — a remittance that fails
must return everything.

### S15 — Remittance delivered (two entries, one per currency leg)

The same transfer settling at 350.00 PKR/GBP:

```
# leg 1 — send currency leaves          idem: remit:<id>:out
DR  LIABILITY:USER:u1:GBP:HELD                  10,250
CR  ASSET:SYSTEM:CLEARING:REMIT:GBP             10,000
CR  INCOME:SYSTEM:FEES:REMIT:GBP                   250

# leg 2 — receive currency owed         idem: remit:<id>:in
DR  ASSET:SYSTEM:CLEARING:REMIT:PKR          3,500,000   (paisa)
CR  LIABILITY:SYSTEM:REMIT_PAYABLE:PKR       3,500,000
```

Two entries because I1 is per-asset — the same reason S3 splits an FX
conversion. Each leg balances within its own currency; neither could balance
across the pair.

**The recipient is usually not a platform user**, so leg 2 credits a payable to
the delivery partner rather than a user's wallet. When the recipient *does* hold
a FinFusion wallet — the `wallet` delivery method — leg 2 credits
`LIABILITY:USER:u2:PKR:AVAILABLE` instead and no payable is created. The
corridor is the same; only the last hop differs.

The fee is taken in the **send** currency, from the held gross. Taking it from
the receive side would mean quoting a recipient amount and then delivering less
than quoted, which is the practice the "Wise-style transparency" in P04
§Outputs exists to avoid.

Clearing nets to zero across the pair as the partner settles; reconciliation
asserts it (M13), as with S3.

**A transfer that does not go reverses S14 with S5, not with a new scheme.** The
release is `DR HELD → CR AVAILABLE` for the **gross**, keyed `remit:<id>:refund`
— the ordinary hold release, because that is exactly what it is: nothing ever
left, so there is nothing to unwind on the system side. Writing a "remittance
refund" scheme would have added a sixteenth template that posts identically to
an existing one, and two names for one movement is how a reconciliation stops
matching. The three cases that use it — partner rejection, retries exhausted,
and a compliance rejection — are recorded in `phase-4.md`.

The gross is returned in every one of them, fee included. The fee buys delivery;
charging for a delivery that did not happen is defensible in a spreadsheet and
indefensible to the sender, which is the same argument S8 makes about a returned
bank transfer.

## 3d. Three M04 movements that deliberately did **not** get a scheme

### Auto-pay — reuses **S10**

An auto-pay rule paying a bill posts exactly what a person tapping *Pay* posts.
The rule decides *when* and *whether*, not *how the money moves*, and a separate
scheme would be a second implementation of a movement that is not different.

The distinction is carried on the event instead: `bill.paid` has an
`autopayRuleId`, null when a human paid. Everything downstream that needs to
tell them apart — receipts, notifications, the audit trail — reads that field,
while the ledger sees one kind of bill payment.

Server-enforced caps (P04 §Security) sit in front of the posting, not inside it.
A cap is a decision about whether to post at all.

### A mass-payout item — reuses **S2** or **S6/S7**

Each item in a batch is one payment. Where the recipient holds a wallet it is an
ordinary internal transfer (**S2**); where they are paid to a bank account it is
the bank rail (**S6** then **S7**). A batch is a *scheduling* construct — chunked,
queued, per-item idempotent — and scheduling does not change what a payment is.

The batch itself posts nothing. This matters for reconciliation: the report is
built from the items' own entries, so it can only ever agree with the ledger. A
batch-level posting would create a second source of truth about the same money,
and reconciling a batch against its own summary proves nothing.

Per-item idempotency key: `payout:<batchId>:<rowNumber>`. Derived from the
uploaded row, so re-running a partially-failed batch retries only what did not
post, and re-uploading the same file cannot pay anyone twice.

### A failed payout item — posts nothing at all

Not a scheme because there is no entry. A row that fails validation, or whose
recipient cannot be resolved, moves no money and must leave no trace in the
ledger.

Stated explicitly because the tempting alternative — posting a zero-amount entry
to record the attempt — would violate I2 (every entry has at least two postings
with non-zero amounts) and would put failures in the ledger, which is a record of
money that moved. The attempt belongs in `payout_items.status` and `.error`,
where the reconciliation report reads it. This is also why
`payout.item.completed` carries a nullable `entryId`: a failure with an entry id
would be claiming money moved.

**Built in P4.7, and the schemes held.** Written here in P4.2 before the service
existed, and the implementation added no scheme — `PayoutsService` calls
`P2pService.sendResolved` and `TransfersService.initiate`, so the ledger sees the
same S2 and S6/S7 a person sending by hand produces. Three constraints now
enforce this section in the database rather than by convention:
`payout_paid_has_entry`, `payout_failed_has_no_entry` and
`payout_failed_has_reason`. The full reasoning is
[ADR-011](./decisions/ADR-011-payout-batching.md).

One thing this section did not anticipate, and P4.7 had to decide: **a bank item
is not paid when it is sent.** S6 holds the money and S7 delivers it, so an item
whose transfer has only been initiated stays `pending` — carrying its transfer
id — and becomes `paid` when the rail settles and an entry id exists. Marking it
paid at initiation would have put a `paid` row in a reconciliation report with
nothing behind it, which is precisely what `payout_paid_has_entry` refuses.

## 3e. Cards schemes (M05 — specified in P5.0, before any service posts)

Written before `card-issuing` exists, for the reason §3c was: a scheme invented
while wiring a service is a scheme shaped by whatever was convenient that
afternoon. M04 proved the discipline works — the implementation added no scheme
and the ones written up front held unchanged.

**A cardholder is not charged a fee to spend.** That single decision shapes all
five schemes below. Real card economics put the cost on the *acquiring* side:
the merchant nets less, the cardholder is debited exactly the amount on the
receipt. So a capture credits settlement with the full captured amount and
touches no `INCOME:SYSTEM:FEES:CARD` account at all, and a refund is a clean
reversal of it. Interchange and merchant discount belong to M06, which owns the
merchant's side of the same transaction.

The temptation to charge a card fee here is worth naming, because the chart of
accounts already lists `INCOME:SYSTEM:FEES:CARD` and the account being *there*
reads like an instruction to use it. It exists for the fees a card genuinely
does carry — ATM withdrawal, cross-border markup, physical-card issuance — none
of which is a purchase, and none of which M05 builds.

### S16 — Card authorization (hold)

A 42.50 USD purchase authorized on a USD card:

```
DR  LIABILITY:USER:u1:USD:AVAILABLE              4,250   (cents)
CR  LIABILITY:USER:u1:USD:HELD                   4,250
```

Idempotency key: `card-auth:<authorizationId>`.

Shape-identical to S5, and it still gets its own scheme rather than "reuses S5",
because an authorization is not a hold that is simply released later: it can be
**partially captured, more than once**, with the remainder released separately.
S5 describes a hold with two outcomes; S16 opens a balance that S17 and S18
draw down. Naming it separately is what lets the reconciliation in M13 ask "how
much is held against open card authorizations" and get an answer.

Net worth is untouched — value moves between the user's own sub-accounts — so
I7 holds throughout the authorization's life.

### S17 — Card capture (hold → settlement)

The merchant captures 42.50 of a 42.50 authorization:

```
DR  LIABILITY:USER:u1:USD:HELD                   4,250
CR  ASSET:SYSTEM:SETTLEMENT:CARD:USD             4,250
```

Idempotency key: `card-capture:<captureId>`.

**Only the captured slice moves.** A partial capture of 30.00 against a 42.50
authorization posts 3,000 and leaves 1,250 held, because a merchant may capture
again — a split shipment is one authorization and two captures. The residual is
discharged by S18 when the merchant voids the rest or the authorization expires,
never silently by S17.

This is the one place where the obvious simplification is wrong: collapsing
"capture 30.00" into "capture 30.00 and release 12.50" would make the second
capture of a split shipment impossible, and the failure would appear weeks later
as a declined capture on a real order rather than as a test failure here.

`SETTLEMENT` rather than `CLEARING` is deliberate and follows the rule in
`coa.settlement`: this is a real external position that only clears when the
card network's statement is reconciled (M13), not an internal leg that nets to
zero within one operation.

### S18 — Card void / authorization release

The un-captured remainder returns to the user:

```
DR  LIABILITY:USER:u1:USD:HELD                   1,250
CR  LIABILITY:USER:u1:USD:AVAILABLE              1,250
```

Idempotency key: `card-void:<authorizationId>`.

Covers three arrivals at the same state — the merchant voids before capturing,
the merchant captures part and abandons the rest, and the authorization expires
unused. One scheme because the money movement is identical in all three; the
*reason* is recorded on the authorization row, which is where a person looks for
it, and not in the ledger, which records what moved.

### S19 — Card refund

A 42.50 purchase refunded in full, after capture:

```
DR  ASSET:SYSTEM:SETTLEMENT:CARD:USD             4,250
CR  LIABILITY:USER:u1:USD:AVAILABLE              4,250
```

Idempotency key: `card-refund:<refundId>`.

Straight to `AVAILABLE`, not back through `HELD`: the authorization is closed,
the money genuinely left, and it is genuinely spendable again on arrival.
Partial refunds post the partial amount; the sum of refunds against one capture
can never exceed it, which the service enforces with a constraint rather than a
check in code.

### S20 — Card chargeback

A disputed 42.50 taken back:

```
DR  ASSET:SYSTEM:SETTLEMENT:CARD:USD             4,250
CR  LIABILITY:USER:u1:USD:AVAILABLE              4,250
```

Idempotency key: `card-chargeback:<chargebackId>`.

**Identical in shape to S19, and deliberately not "reuses S19".** §3b sets the
precedent that a movement reusing another scheme should say so rather than be
duplicated, so the burden is on this entry to justify itself.

It earns a number because the entry `type` is what every downstream reader keys
on, and the two events are not interchangeable to any of them: a refund is the
merchant agreeing, a chargeback is the cardholder disputing and the network
forcing it. M06 will attach merchant liability, a dispute case and a
representment window to the second and none of those to the first; M13's
reporting counts chargeback *rate* as a risk signal and refund rate as a service
signal. Collapsing them into one type would mean recovering the distinction later
from metadata, which is exactly the kind of thing that turns out to have been
lossy.

So: same postings today, different meanings always, and the ledger says which
one happened.

### What M05 deliberately does not post

**Cross-currency purchases.** A USD card used at a PKR merchant would need an FX
leg and a markup. M05 builds the *international* channel control — which is
about the merchant's country, not its currency — and authorizes only in the
card's own asset. Half-building cross-currency would mean a markup nobody
specified applied at a rate nobody pinned, which is worse than not having it.
When it arrives it is S3's two-legged shape plus a markup to
`INCOME:SYSTEM:FEES:CARD`, and the account is already there for it.

**A declined authorization.** Posts nothing, for the same reason a failed payout
item does: the ledger records money that moved, and a decline moved none. The
attempt lives on the `authorizations` row with its decline reason, where the card
statement and the fraud signals in M12 read it.

## 3f. Merchant schemes (M06 — specified in P6.0, before any service posts)

Written before the merchant service exists, for the reason §3c and §3e were:
the schemes decide the service, not the other way round. Four product decisions
shape every entry below; they were taken with the project owner at the start of
Phase 6 and are recorded in **ADR-014**:

| Decision | Value |
|---|---|
| Merchant fee (MDR) | **By method** — FinFusion wallet balance 1.5%; FinFusion card 2.9% + 0.30 |
| Settlement | **T+2** after the payment |
| Rolling reserve | **10% of gross**, released **90 days** after the payment |
| Disputes | Disputed amount **frozen** at open; on merchant **loss** the customer is repaid and the merchant pays a **15.00 dispute fee**; on **win** the money is released, no fee |

And two that followed from them, taken in P6.0 and recorded in the same ADR:

- **Refunds return the fee in proportion.** A full refund leaves the merchant
  exactly where they were before the payment; a 40% refund returns 40% of the
  fee. The alternative — the merchant bears the fee — makes a full refund of a
  fresh payment impossible for a merchant with nothing yet settled, because the
  refund needs more than that payment put in the merchant's buckets.
- **A lost dispute is repaid like a refund, plus the dispute fee.** The
  proportional processing fee comes back from income; the 15.00 is the penalty.
  So the fee is never frozen (the platform already holds it), and what the
  merchant must cover is exactly what the payment put into their buckets.

**Amounts.** Fee = `round_half_up(gross × bps / 10 000) + fixed`; reserve =
`round_half_up(gross × 10%)`; net = `gross − fee − reserve`. A zero-amount leg is
**omitted**, never posted as zero (I2). The minimum charge is **0.50** in the
payment's currency, which keeps `net ≥ 0` for the card fee's fixed part.

**Where a merchant's money sits.**

| Account | Meaning |
|---|---|
| `LIABILITY:MERCHANT:<id>:<asset>:PENDING_SETTLEMENT` | Paid, not yet T+2 |
| `LIABILITY:MERCHANT:<id>:<asset>:SETTLED` | Available: withdrawable, spent by refunds after pending |
| `LIABILITY:MERCHANT:<id>:<asset>:RESERVE` | The 10%, held for 90 days |
| `LIABILITY:MERCHANT:<id>:<asset>:DISPUTED` | Frozen against an open dispute. **An addition to the chart** — doc 10 lists the other three; a dispute freeze needs a place that is none of them |
| `EXPENSE:SYSTEM:LOSSES:<context>:<asset>` | What the platform absorbs when a merchant cannot cover a lost dispute (context `DISPUTES`), or a cardholder cannot be re-debited after a won representment (`CHARGEBACKS`) |

Every merchant liability is covered by I4: the ledger refuses to take any of
them below zero, so "the merchant cannot cover it" is always an explicit branch
in the service and never a negative balance.

**Worked numbers.** A 100.00 USD payment:

| | Wallet | Card |
|---|---|---|
| Fee | 1.50 | 3.20 (2.90 + 0.30) |
| Reserve | 10.00 | 10.00 |
| Net to pending | 88.50 | 86.80 |

### S21 — Merchant payment from a FinFusion wallet

```
DR  LIABILITY:USER:c1:USD:AVAILABLE                   10,000
CR  LIABILITY:MERCHANT:m1:USD:PENDING_SETTLEMENT       8,850
CR  LIABILITY:MERCHANT:m1:USD:RESERVE                  1,000
CR  INCOME:SYSTEM:FEES:MERCHANT:USD                      150
```

Idempotency key: `merchant-pay:<paymentId>`. One entry per payment, including
each partial payment of an invoice and each subscription cycle — the payment row
says *why* the customer paid; the scheme is the same.

The customer is debited exactly the amount on the receipt. The customer pays no
fee to pay a merchant, for the reason §3e gives for cards: the merchant's price
already carries the cost.

### S22 — Merchant payment by FinFusion card (the acquiring leg)

After S16 (authorize) and S17 (capture) have moved the cardholder's money to the
card network's settlement position, the network pays the acquirer:

```
DR  ASSET:SYSTEM:SETTLEMENT:CARD:USD                  10,000
CR  LIABILITY:MERCHANT:m1:USD:PENDING_SETTLEMENT       8,680
CR  LIABILITY:MERCHANT:m1:USD:RESERVE                  1,000
CR  INCOME:SYSTEM:FEES:MERCHANT:USD                      320
```

Idempotency key: `merchant-pay:<paymentId>`.

On an on-us transaction — a FinFusion card at a FinFusion merchant — S17 credits
`SETTLEMENT:CARD` and S22 debits it by the same amount, so the position nets to
zero exactly as a real network settlement file would. Posted **after** the
capture succeeds and never before: a captured payment with no acquiring leg is a
reconciliation break M13 can see; an acquiring leg with no capture is money
created from nothing.

### S23 — Settlement (T+2)

The payments due today, net of whatever refunds and freezes have already drawn
on them:

```
DR  LIABILITY:MERCHANT:m1:USD:PENDING_SETTLEMENT       8,850
CR  LIABILITY:MERCHANT:m1:USD:SETTLED                  8,850
```

Idempotency key: `merchant-settle:<settlementId>`. One entry per settlement
batch (merchant × asset × run).

**Debt recovery.** When a merchant owes the platform from a lost dispute they
could not cover (S28), settlement repays it first:

```
DR  LIABILITY:MERCHANT:m1:USD:PENDING_SETTLEMENT       8,850
CR  EXPENSE:SYSTEM:LOSSES:DISPUTES:USD                 2,000    (the shortfall the platform absorbed)
CR  INCOME:SYSTEM:FEES:MERCHANT:USD                    1,500    (the unpaid dispute fee)
CR  LIABILITY:MERCHANT:m1:USD:SETTLED                  5,350
```

Crediting the expense account reverses the loss the platform booked, which is
what the income statement should show when a merchant pays back.

### S24 — Reserve release (after 90 days)

```
DR  LIABILITY:MERCHANT:m1:USD:RESERVE                  1,000
CR  LIABILITY:MERCHANT:m1:USD:SETTLED                  1,000
```

Idempotency key: `merchant-reserve-release:<paymentId>`. Per payment, not per
batch, because each payment's reserve has its own release date and may already
have been partly drawn by a refund or a freeze.

### S25 — Merchant refund

A 40.00 refund of the 100.00 wallet payment above, before it settled:

```
DR  INCOME:SYSTEM:FEES:MERCHANT:USD                       60    (40% of the 1.50 fee, returned)
DR  LIABILITY:MERCHANT:m1:USD:RESERVE                    400    (40% of that payment's reserve)
DR  LIABILITY:MERCHANT:m1:USD:PENDING_SETTLEMENT       3,540    (the rest, from that payment's pending)
CR  LIABILITY:USER:c1:USD:AVAILABLE                    4,000
```

Idempotency key: `merchant-refund:<refundId>`.

**The draw order.** Fee in proportion; reserve in proportion, up to what that
payment still has reserved; then **that payment's** remaining pending; then
`SETTLED`. Drawing from *that payment's* pending — not the merchant's pending in
general — is what keeps the pending account equal, at every moment, to the sum
of the unsettled remainders of the payments that fed it, which is the invariant
settlement relies on.

For a **card** payment the credit leg is `ASSET:SYSTEM:SETTLEMENT:CARD`, and the
card service then posts S19 (settlement → cardholder), so the card statement
shows a refund and the network position nets to zero.

If the payment's buckets and `SETTLED` together cannot cover it, the refund is
**refused** with the amount the merchant is short. A refund is the merchant's
choice; the platform does not lend for it.

### S25r — A card refund the network refused (added in P6.3)

A card refund is two entries: S25 moves the money from the merchant's buckets
to `SETTLEMENT:CARD`, then the card service returns it to the cardholder (S19).
S25 goes first because the ledger's I4 check is what decides, atomically,
whether the merchant can cover it. If the card service then refuses the refund
for good — the capture was charged back in between — S25 must not stand alone,
or the network position would carry money nobody receives. S25r is S25 exactly
undone, bucket by bucket:

```
DR  ASSET:SYSTEM:SETTLEMENT:CARD:USD                  4,000
CR  INCOME:SYSTEM:FEES:MERCHANT:USD                     128
CR  LIABILITY:MERCHANT:m1:USD:RESERVE                   400
CR  LIABILITY:MERCHANT:m1:USD:PENDING_SETTLEMENT      3,000
CR  LIABILITY:MERCHANT:m1:USD:SETTLED                   472
```

Idempotency key: `merchant-refund-reversal:<refundId>`. The payment's
remainders are restored by the same amounts in the same transaction that marks
the refund failed, so ADR-014 §5's invariant holds either side of it. A
transient refusal (the card service is down) is retried with the refund's own
key, never reversed. A wallet refund has no second leg and never needs this.

### S26 — Dispute freeze

A 100.00 dispute on the wallet payment, three days later (so settled):

```
DR  LIABILITY:MERCHANT:m1:USD:RESERVE                  1,000
DR  LIABILITY:MERCHANT:m1:USD:SETTLED                  8,850
CR  LIABILITY:MERCHANT:m1:USD:DISPUTED                 9,850
```

Idempotency key: `merchant-dispute-freeze:<disputeId>`.

The amount frozen is the disputed amount **less its proportional fee** (1.50
here), because S28 returns the fee from income rather than from the merchant.
Same draw order as S25. The split — how much came from which bucket — is stored
on the dispute, because S27 must return it to the same places.

**A merchant who cannot cover it.** The freeze takes what is there and records
the remainder as `unfrozen`. It is never refused: a dispute is the customer's
right, and a merchant who has withdrawn everything does not get to make it
disappear.

*As built (P6.8).* The split is planned with the payment locked, stored, and
the payment's reserve and pending remainders reduced in the same transaction;
S26 posts after commit. `SETTLED` is read before the lock, so it can move before
the post: the ledger then refuses (I4), and because a refused entry is never
recorded the key is free — the `SETTLED` part is re-planned against what is
there, the difference moved to `unfrozen`, and S26 posted again. An outage is
retried by the disputes job with the same plan and key.

### S27 — Dispute won by the merchant

The exact inverse of S26, bucket by bucket:

```
DR  LIABILITY:MERCHANT:m1:USD:DISPUTED                 9,850
CR  LIABILITY:MERCHANT:m1:USD:RESERVE                  1,000
CR  LIABILITY:MERCHANT:m1:USD:SETTLED                  8,850
```

Idempotency key: `merchant-dispute-release:<disputeId>`. Reserve goes back to
reserve (it still has a release date), pending back to pending (it still settles
on schedule). Releasing everything to `SETTLED` would be simpler and would pay
the merchant early for having been disputed.

*As built (P6.8)* — one exception, the other side of the same rule: a part
whose bucket has **emptied for good** while the dispute ran — the payment
settled, so its pending is gone; its reserve was released — goes to `SETTLED`,
where it would be by now. Returning it to `PENDING_SETTLEMENT` would strand it:
no future run settles a payment twice. The same applies to a withdrawn
customer dispute.

### S28 — Dispute lost by the merchant

```
DR  LIABILITY:MERCHANT:m1:USD:DISPUTED                 9,850
DR  INCOME:SYSTEM:FEES:MERCHANT:USD                      150    (the proportional fee, as in a refund)
CR  LIABILITY:USER:c1:USD:AVAILABLE                   10,000

DR  LIABILITY:MERCHANT:m1:USD:SETTLED                  1,500    (the dispute fee)
CR  INCOME:SYSTEM:FEES:MERCHANT:USD                    1,500
```

Idempotency keys: `merchant-dispute-loss:<disputeId>` and
`merchant-dispute-fee:<disputeId>` — two entries, because the second may not be
payable and the first must never wait for it.

**Shortfall.** Anything left `unfrozen` by S26 is paid to the customer from
`EXPENSE:SYSTEM:LOSSES:DISPUTES` — the customer is made whole regardless — and
recorded as a merchant **debt**. A dispute fee the merchant's `SETTLED` cannot
cover is also a debt. S23 recovers both, in that order.

For a **card** payment the customer leg credits `ASSET:SYSTEM:SETTLEMENT:CARD`
and the card service posts S20, so the cardholder's statement shows a
chargeback. For a dispute that **began** as a network chargeback, S20 was already
posted when it opened; S28's customer leg still credits `SETTLEMENT:CARD`, which
is what closes the network's position.

### S29 — Merchant withdrawal to the owner's FinFusion wallet

```
DR  LIABILITY:MERCHANT:m1:USD:SETTLED                 50,000
CR  LIABILITY:USER:owner:USD:AVAILABLE                50,000
```

Idempotency key: `merchant-withdraw:<withdrawalId>`. Only from `SETTLED`, only
to the account owner's wallet, and step-up gated. Payout to a bank account is
S6/S7 from the owner's wallet — one rail for money leaving the platform.

### S30 — Card chargeback reversed (the merchant won a representment)

A dispute that began as a network chargeback (S20 already returned the money to
the cardholder) and that the merchant then won:

```
DR  LIABILITY:USER:c1:USD:AVAILABLE                   10,000
CR  ASSET:SYSTEM:SETTLEMENT:CARD:USD                  10,000
```

Idempotency key: `card-chargeback-reversal:<chargebackId>`. A card scheme, posted
by the card service; numbered here because M06 is what makes it reachable.

If the cardholder has spent the money, whatever they cannot cover is taken from
`EXPENSE:SYSTEM:LOSSES:CHARGEBACKS` instead — an issuer that loses a
representment and cannot collect bears the loss, and the ledger says so rather
than taking a user negative.

*As built (P6.8).* Only a chargeback the **cardholder** started can be reversed
(`initiated_by`, card-issuing migration 0006); one the acquirer started is a
dispute the merchant lost, final. The collected / uncollected split is stored
on the chargeback before it posts, so a retry after a lost reply posts the same
split under the same key and the ledger's replay answers — re-reading the
balance, lower now by what the first attempt took, would record a split the
ledger never posted. A refusal (the cardholder spent between the read and the
post) is never recorded, so the split is re-planned once.

### What M06 deliberately does not post

**Cross-currency checkout.** A merchant pricing in PKR paid from a USD wallet
would need an FX leg (S3) and a pinned quote at checkout. Checkout accepts the
customer's wallet in the checkout's own currency; a customer without that
balance converts first. Half-building it would mean a rate nobody pinned applied
at a moment nobody chose.

**Test-mode payments.** `ffk_test_` keys run the whole API and fire real signed
webhooks, and post **nothing** — a test payment that moved ledger money would
not be a test. They are marked `livemode: false` everywhere they appear.

**A declined or abandoned checkout.** Posts nothing. The session row records it.

## 3g. Agents and engagement schemes (M07 — specified in P7.0, before any service posts)

Written before the engagement service exists, as §3c, §3e and §3f were. The
product numbers are the project owner's answers at the start of Phase 7,
recorded in **ADR-019** with the decisions that follow from them:

| Decision | Value |
|---|---|
| Agent cash currency | **PKR only** — cash is local |
| Cash-in | **Free** for the customer; FinFusion pays the agent **0.5%** commission |
| Cash-out | Customer pays **1.5%** (minimum **Rs 15**); split **agent 60% / super-agent 10% / FinFusion 30%** (with no super-agent, the 10% stays with FinFusion) |
| Cash limits | **Rs 50,000** per cash-in or cash-out; **Rs 100,000** per customer per day in each direction; always inside the customer's KYC tier limits |
| Cashback (first campaign) | **10%** on bill payments, at most **Rs 200** per bill, campaign budget **Rs 100,000** |
| Referrals | Inviter **Rs 200** (Rs 300 from the 5th referral, Rs 500 from the 10th); new user **Rs 100**; paid once the new user is KYC-verified and has made a first payment of at least **Rs 500** |
| Loyalty points | **1 point per Rs 100** spent; **10 points = Rs 1**; redeemed from **500 points** |
| Nano-loan | **Rs 1,000–25,000** by credit score; **30 days**, **2 installments** (day 15, day 30); **5% flat** service charge; **Rs 100** late fee once an installment is overdue; **defaulted and written off 30 days after the due date**; no new loan until it is repaid |

**Amounts.** Commission = `round_half_up(amount × 50 / 10 000)`. Cash-out fee =
`max(round_half_up(amount × 150 / 10 000), 15.00)`; agent share =
`round_half_up(fee × 60%)`, super-agent share = `round_half_up(fee × 10%)`,
FinFusion = the rest — so the three always add up to the fee exactly. A zero leg
is omitted, never posted as zero (I2).

**Where the money sits — additions to the chart (doc 10).**

| Account | Meaning |
|---|---|
| `LIABILITY:AGENT:<id>:PKR:FLOAT` | The agent's e-money float (doc 10). Spent by cash-in, refilled by cash-out and top-ups |
| `LIABILITY:AGENT:<id>:PKR:COMMISSION` | Commission earned and not yet settled to the agent's wallet. **An addition** — mixing it into the float would make the float change every time an agent is paid, and the float reconciliation meaningless |
| `EXPENSE:SYSTEM:AGENT_COMMISSION:PKR` | What FinFusion pays agents for cash-in. **An addition**: doc 10 says "EXPENSE:REWARDS or INCOME split"; it is neither a customer reward nor income |
| `INCOME:SYSTEM:FEES:AGENT:PKR` | FinFusion's share of the cash-out fee (a new fee domain) |
| `EXPENSE:SYSTEM:REWARDS:<campaign>:PKR` | Cashback, referral, promo and mission payouts, per campaign (doc 10) |
| `LIABILITY:SYSTEM:LOYALTY_POINTS:PKR` | The value of points earned and not yet redeemed. **An addition** — points are a promise of money, so they are a liability from the moment they are earned |
| `ASSET:SYSTEM:LOANS_RECEIVABLE:PKR` | Loan principal the customers owe. **Replaces doc 10's `DR EQUITY:LENDING_POOL`**, which would have recorded a loan as money gone, with nothing saying it is owed (ADR-019 §4) |
| `EXPENSE:SYSTEM:LOSSES:LOANS:PKR` | Principal written off when a loan defaults; credited back if it is later repaid |
| `INCOME:SYSTEM:FEES:LOAN:PKR` | The 5% service charge and late fees, recognised when collected |

Every liability above is covered by I4: the ledger refuses to take any of them
below zero. An agent with too little float cannot do a cash-in; nobody can
redeem points that were never earned.

### S31 — Cash-in at an agent

A customer hands an agent Rs 5,000 in cash; the agent's float pays it into the
customer's wallet, and FinFusion pays the agent 0.5%:

```
DR  LIABILITY:AGENT:a1:PKR:FLOAT                      500,000
CR  LIABILITY:USER:c1:PKR:AVAILABLE                   500,000
DR  EXPENSE:SYSTEM:AGENT_COMMISSION:PKR                 2,500
CR  LIABILITY:AGENT:a1:PKR:COMMISSION                   2,500
```

Idempotency key: `agent-cashin:<agentTxId>`. One entry, so the customer is never
credited without the agent being paid, or the reverse.

### S32 — Cash-out at an agent

The customer takes Rs 5,000 in cash and pays the 1.5% fee (Rs 75) from their
wallet; the agent's float is refilled by the amount they paid out:

```
DR  LIABILITY:USER:c1:PKR:AVAILABLE                   507,500
CR  LIABILITY:AGENT:a1:PKR:FLOAT                      500,000
CR  LIABILITY:AGENT:a1:PKR:COMMISSION                   4,500    (60% of the fee)
CR  LIABILITY:AGENT:s1:PKR:COMMISSION                     750    (10% — the agent's super-agent)
CR  INCOME:SYSTEM:FEES:AGENT:PKR                        2,250    (the rest)
```

Idempotency key: `agent-cashout:<agentTxId>`. The customer authorises it with a
one-time code; the amount counts against their outbound limits like any other
payment (ADR-010).

### S33 — Float top-up from the agent's own wallet

```
DR  LIABILITY:USER:owner:PKR:AVAILABLE              10,000,000
CR  LIABILITY:AGENT:a1:PKR:FLOAT                    10,000,000
```

Idempotency key: `agent-float-topup:<topupId>`. The agent's owner is the only
wallet that can fund their float, and only with a step-up.

### S34 — Float distribution, super-agent to sub-agent

```
DR  LIABILITY:AGENT:s1:PKR:FLOAT                     2,000,000
CR  LIABILITY:AGENT:a1:PKR:FLOAT                     2,000,000
```

Idempotency key: `agent-float-transfer:<transferId>`. Only down the hierarchy,
from a super-agent to one of their own sub-agents, or back up when the
super-agent recalls it.

### S35 — Settlement: commission (and spare float) to the agent's wallet

```
DR  LIABILITY:AGENT:a1:PKR:COMMISSION                   7,000
DR  LIABILITY:AGENT:a1:PKR:FLOAT                     1,000,000
CR  LIABILITY:USER:owner:PKR:AVAILABLE               1,007,000
```

Idempotency key: `agent-settle:<settlementId>`. Commission in full; float only
as much as the agent chooses to return. The settlement report reconciles both
against the agent's own transactions.

### S36 — A reward paid in money (cashback, referral, promo, mission)

10% cashback on a Rs 1,500 bill:

```
DR  EXPENSE:SYSTEM:REWARDS:BILLS10:PKR                 15,000
CR  LIABILITY:USER:c1:PKR:AVAILABLE                    15,000
```

Idempotency key: `reward-grant:<grantId>`. The campaign's code is the account's
context, so each campaign's spend is its own ledger balance; the budget is
checked against the grants before posting.

### S37 — Loyalty points earned

Rs 1,500 spent earns 15 points, worth Rs 1.50:

```
DR  EXPENSE:SYSTEM:REWARDS:LOYALTY:PKR                    150
CR  LIABILITY:SYSTEM:LOYALTY_POINTS:PKR                   150
```

Idempotency key: `points-earn:<pointsTxId>`. The cost is booked when the
points are earned, not when they are spent.

### S38 — Loyalty points redeemed

500 points for Rs 50:

```
DR  LIABILITY:SYSTEM:LOYALTY_POINTS:PKR                 5,000
CR  LIABILITY:USER:c1:PKR:AVAILABLE                     5,000
```

Idempotency key: `points-redeem:<pointsTxId>`.

### S39 — Nano-loan disbursed

A Rs 10,000 loan:

```
DR  ASSET:SYSTEM:LOANS_RECEIVABLE:PKR               1,000,000
CR  LIABILITY:USER:c1:PKR:AVAILABLE                 1,000,000
```

Idempotency key: `loan-disburse:<loanId>`. The receivable holds principal
only, so its balance always equals the outstanding principal of every open
loan — a check the service runs.

### S40 — Installment repaid

Half the principal plus half the 5% charge; an overdue installment adds the
Rs 100 late fee:

```
DR  LIABILITY:USER:c1:PKR:AVAILABLE                   535,000
CR  ASSET:SYSTEM:LOANS_RECEIVABLE:PKR                 500,000
CR  INCOME:SYSTEM:FEES:LOAN:PKR                        35,000    (Rs 250 charge + Rs 100 late fee)
```

Idempotency key: `loan-repay:<repaymentId>`. The charge is income only when it
is collected — a charge on a loan that defaults was never earned.

### S41 — Loan written off at default

```
DR  EXPENSE:SYSTEM:LOSSES:LOANS:PKR                   500,000
CR  ASSET:SYSTEM:LOANS_RECEIVABLE:PKR                 500,000
```

Idempotency key: `loan-writeoff:<loanId>`. The remaining principal only.

### S42 — A written-off loan repaid after all

```
DR  LIABILITY:USER:c1:PKR:AVAILABLE                   535,000
CR  EXPENSE:SYSTEM:LOSSES:LOANS:PKR                   500,000
CR  INCOME:SYSTEM:FEES:LOAN:PKR                        35,000
```

Idempotency key: `loan-repay:<repaymentId>`. Crediting the loss account reverses
the loss where it was booked, as S23 does for a merchant's debt.

### What M07 deliberately does not post

**Physical cash.** The cash in an agent's drawer is outside the platform. The
float is what FinFusion owes the agent; the settlement report shows the cash
the agent *should* hold (cash-ins received less cash-outs paid) so the agent can
count it, but the ledger records only e-money.

**A cash operation that is not confirmed.** The customer's one-time code is
checked before anything posts; an expired or wrong code posts nothing.

**Points that are offered but not earned.** A mission's promised points are
booked (S37) when the mission is claimed, not when it is shown.

## 4. Schemes reserved for later modules (extend this section as built)

| Module | Movement | Sketch |
|---|---|---|
| ~~M04 bills~~ | *Superseded by §3c* | Sketched here before P4.2; the real schemes are S10–S15 |
| ~~M05 cards~~ | *Superseded by §3e* | Sketched here before P5.0; the real schemes are S16–S20 |
| ~~M06 merchant~~ | *Superseded by §3f* | Sketched here before P6.0; the real schemes are S21–S30 |
| ~~M07 agents~~ | *Superseded by §3g* | Sketched here before P7.0; the real schemes are S31–S42 |
| M08 spot | Trade fill | hold → move base/quote between maker/taker, fee to `INCOME:FEES:TRADE_SPOT` |
| M09 chain | Deposit | `CR user:PENDING` (contra `ASSET:HOT_WALLET`); on confirmations `DR user:PENDING` → `CR user:AVAILABLE` |
| M10 derivatives | Funding / liquidation | margin to `:HELD`; losses beyond margin to `EQUITY:INSURANCE_FUND` |
| M11 earn/P2P | Escrow / yield | `ESCROW` holdings; yield from `LIABILITY:SYSTEM:UNSETTLED_YIELD` |

## 5. Verification status (Phase 2)

| Check | Method | Result |
|---|---|---|
| S1 exact amounts | live E2E via gateway | USD 10,000.00 · PKR 1,000,000.00 · USDT 5,000 · BTC 0.1 · ETH 2 ✅ |
| S1 idempotent | re-trigger approval | no double grant ✅ |
| S3 convert | live E2E | 100 USD → 27,650.90 PKR net, fee 138.94 ✅ |
| I4 overdraft | convert > balance | 422 ✅ |
| I5 idempotency | replay same key | single entry, no double-spend ✅ |
| I7 global balance | `/health/ledger` | `ok=true, drift=0` ✅ |
| Concurrency | 25 parallel converts on one hot account | balance exact (10,000.00 → 9,975.00), **no lost updates** ✅ |

Repeatable: `node scripts/verify-phase2.js 25` and `pnpm --filter @finfusion/money-service test`.
