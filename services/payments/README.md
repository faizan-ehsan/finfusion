# Payments service (M03 + M04)

Owns the *intent and policy* around a money movement. It never touches balances:
every movement is posted through the money service's ledger, and this service
stores why it happened, who authorised it, and what it cost.

Port `3007`, Postgres schema `payments`. Its routes are spread across several
gateway prefixes — `/api/v1/payments`, `/transfers`, `/links`, `/schedules`,
`/activity`, `/billers`, `/bills`, `/autopay`, `/topups`, `/donations`,
`/vouchers`, `/remit` — because the service is organised by *movement*, not by
one noun. Every one of those prefixes must be in `services/api-gateway/src/routes.ts`
or the endpoint is unreachable from the edge; a test enforces it, after P4.6
shipped `/remit` without one.

## M04 — Payments II (P4.3 – P4.9)

| Endpoint | Purpose |
|---|---|
| `GET /billers`, `POST /bills/fetch`, `POST /bills/:id/pay` | Deterministic bills: one reference has one bill this month, the same on every machine. No `Idempotency-Key` on pay — the ledger key is derived from the bill id, so a client cannot mint a fresh key and pay twice |
| `GET /bills/history`, `GET\|POST\|DELETE /bills/saved` | History, and billers kept so a reference need not be retyped |
| `GET\|POST\|PATCH\|DELETE /autopay`, `GET /autopay/:id/runs` | Standing instructions with a server-side cap. Step-up is checked at **creation**, never at execution — nobody is present at 3am to re-authenticate |
| `GET /topups/operators\|bundles\|detect`, `POST /topups` | Recharges, with longest-prefix operator detection. The number is the counterparty, not the operator — numbers port |
| `GET /donations/causes`, `POST /donations` | Giving, with no platform fee. `providerPayment` *throws* if a donation is passed one |
| `GET /vouchers/denominations`, `POST /vouchers`, `POST /vouchers/redeem` | Bearer instruments. **The code is returned once and only its hash is stored**, so it appears in no notification, receipt or log |
| `GET /remit/corridors`, `POST /remit/quote` | Five corridors; a quote prices **every** delivery method so there is something to compare, and carries the market mid rate beside ours |
| `POST /remit`, `GET /remit/:id`, `GET /remit/history` | Fund a quoted transfer, and track it through corridor-specific stages |
| `GET\|POST /remit/recipients`, `PATCH\|DELETE /remit/recipients/:id` | Payees abroad. The destination is deliberately **not** editable — see below |
| `POST /payouts/batches`, `POST /payouts/batches/csv` | Mass payouts, ≤10k rows. Partial rejection is a **201** with the bad rows listed against the uploader's own line numbers; a batch where *nothing* can be paid is a **422** carrying the same per-row details and creates no batch. Throttled to ten a minute — validating a batch resolves every recipient in it |
| `GET /payouts/batches/:id`, `GET /payouts/batches/:id/items` | Batch counts and per-item status (screen 47) |
| `GET /payouts/batches/:id/reconciliation` | The report, as a CSV file. Every `paid` row names a ledger entry |
| `POST /payouts/batches/:id/approve\|retry\|cancel` | Dual approval, re-queue the failed rows, or stop. A cancel is "stop", not "undo" |
| `GET\|POST /savings/pockets`, `GET\|PATCH /savings/pockets/:id` | Goal-based pockets (screens 54–55). A pocket has **no balance column** — the balance is the ledger sub-account, read on demand |
| `POST /savings/pockets/:id/deposit\|withdraw\|close` | Money in and out (S12). No step-up and no `Idempotency-Key`: this moves between two of the *same user's* sub-accounts, so there is no destination for an attacker to choose |
| `GET /savings/pockets/:id/movements` | Deposits, round-ups, profit and withdrawals, each naming its ledger entry |
| `POST /savings/deposits`, `POST /savings/projection` | Open a term deposit, or price one first (screen 56). The projection is the **same arithmetic** the accrual job runs, so what the card promises is what gets paid |
| `GET\|POST /savings/rules`, `POST /savings/pockets/:id/rules`, `DELETE /savings/rules/:id` | Round-up and auto-save. Both the flat and nested create exist and share one implementation |
| `GET /insights/categories` | The seeded spend categories, bilingual, in display order |
| `GET /insights/spend` | Spend by category **and** by counterparty in one response — one screen section, one scan. Savings and self-transfers are excluded from the total and reported separately |
| `GET /insights/cashflow` | `in`, `out` and `spent` per month. Three numbers, because the gap between `out` and `spent` is where savings live |
| `GET /insights/transactions`, `PATCH /insights/transactions/:kind/:id` | The categorised list, and a correction that wins permanently. Keyed on `:kind` **and** `:id` because the feed reuses source-table ids across kinds |
| `GET\|PUT /insights/budgets`, `DELETE /insights/budgets/:id` | Monthly caps with spend against them, in the budget's own currency |

### Eleven decisions worth knowing before changing anything here

**Catalogues are code, not tables.** Billers, operators and corridors all live in
gateway classes rather than seeded rows, and all three made the same call for the
same reason: a catalogue row with no engine behind it is a route the UI offers
and the pricing logic cannot serve. P04 §Data lists all three as tables; the
deviation is recorded in migrations 0008, 0012 and 0015.

**Every outbound movement is counted in one place.** `payments.outbound_usd`
(ADR-010) unions payments, transfers, bills, top-ups, donations, vouchers and
remittances. Before it, a tier-0 user could exhaust their daily limit on P2P and
still wire money out, because the limit query only read one table. A test fails
if a table carrying `usd_minor` is neither in the view nor in a declared
exclusion list with a reason.

**A held transfer returns the fee too.** Remittance, voucher expiry and returned
bank transfers all refund the **gross**. The fee buys delivery; charging for a
delivery that did not happen is defensible in a spreadsheet and indefensible to
the sender.

**A saved payee's destination cannot be edited.** `PATCH /remit/recipients/:id`
changes the nickname, the name and the bank — never the IBAN or phone number.
Editing a destination in place would silently redirect every future transfer to
a payee the sender still recognises by nickname, which is an account takeover
wearing the costume of a typo fix. Correcting one means saving the new
destination and forgetting the old.

**A payout batch posts nothing.** Each item is one payment — S2 to a wallet,
S6/S7 to a bank — made through the *same* services a person tapping Send uses.
The batch owns no ledger account and has no entry id in its schema. That is what
lets the reconciliation report be checked against the ledger rather than against
another copy of itself, and it is why an item shows up in the feed, counts
against limits and gets a receipt with no code in the payout service to arrange
it. Reasoning and costs in
[ADR-011](../../docs/decisions/ADR-011-payout-batching.md).

**A background worker has no JWT, so it must read the tier rather than assume
one.** `PayoutsJobs` looks the payer's tier up from KYC once per chunk. The first
version passed `undefined`, which `RiskService` reads as `tier0` — so every
payout item was judged against a $500 daily cap regardless of who sent it, and a
verified business would have had its payroll refused. Auto-pay learned the same
lesson in P4.4. If you write another job that moves money, this is the line to
copy.

**A savings pocket has no balance column.** `savings_pockets` holds what a
pocket *is* — its name, its goal, its term; how much is in it lives in
`LIABILITY:USER:<user>:<asset>:SAVINGS:<pocket>` and is read on demand. A column
as well would be a second answer to one question, and the two would disagree the
first time a posting succeeded and an `UPDATE` did not. `accrued_minor` is not
an exception: it is the sum of profit *paid*, which the postings cannot answer
cheaply and which screen 55 asks for on every render.

There is also no `deposits_term` table, which M04 §Data names. A term deposit is
a pocket with `kind = 'term'` and four more columns; the reasoning and its costs
are in migration `0020_savings.sql`.

**The savings projection and the accrual job are the same arithmetic.**
`project()` returns `dailyProfit × days`, not the closed form, because the job
credits a *truncated* amount each day and the closed form drifts from it. Screen
56 promising 12.45 while the worker pays 12.40 is a defect that surfaces at the
end of a 365-day term, to a user who cannot be told it was rounding. A test
asserts the two agree to the minor unit across a full term, and it is the most
valuable test in the savings suite.

Accrual is on the **principal**, never on the running balance — accruing on the
balance would compound daily, and this product does not compound.

**A round-up must never fail a payment.** The interceptor hangs off
`pay.p2p.sent` in the outbox relay, and a failure there is caught and logged
rather than retried. A savings feature that could bounce somebody's transfer is
worse than one that occasionally misses a round-up.

The consequence is that this seam is *structurally incapable of failing loudly*,
which is why it is tested rather than trusted — and why the missing constructor
argument that left `this.savings` undefined in the relay spec (P4.8) would never
have surfaced on its own. Every round-up carries a cap for the same class of
reason: without one, a 0.01 payment rounded to the nearest 100.00 moves 99.99
out of a wallet to save a penny, working exactly as specified.

**Analytics denormalises the movement; nothing else here does.**
`transaction_categories` carries the amount, direction, asset, USD value,
counterparty and date beside the category, so every insights query is one
indexed aggregate rather than a join against the activity feed — which is a
`UNION ALL` over eight tables computed per user, per request.

That is normally how two sources of truth start disagreeing. It is safe here for
a specific reason: **these are settled facts, not balances.** A payment that
moved 12.40 moved 12.40 forever. Compare the savings pocket two entries up,
which stores no balance precisely because a balance is live.

Two consequences worth knowing. Savings and self-transfers are marked
`is_spending = false` and excluded from the spend total — counting them would
tell somebody they spent money they still have. And `transaction_categories` is
deliberately **not** in `outbound_usd`: it records movements already counted from
the tables they came from, so including it would count every outbound movement
twice. Both are asserted by tests rather than left as comments.

**A user's category correction is protected by a database trigger, not by
code.** There are three writers — the outbox relay, the backfill, and M12's ML
categoriser — and "remember not to clobber the user" is not something three code
paths reliably remember. The failure it prevents is quiet: somebody fixes a
category, a job runs overnight, and it is wrong again by morning.

### Driving the timed work

Eight jobs run on intervals: rail (1s), payouts (2s), receipts (3s), scheduler
(5s), remittance (15s), auto-pay (30s), savings (10min), vouchers (1h). Each has
an internal endpoint so a test or a verification script need not wait one out:

```
POST /internal/remit/advance        -H 'x-internal-key: dev-internal-key'
POST /internal/payouts/run          POST /internal/scheduler/run
POST /internal/autopay/run          POST /internal/autopay/reminders
POST /internal/receipts/run         POST /internal/vouchers/expire
POST /internal/savings/accrue       POST /internal/savings/auto-save
POST /internal/outbox/drain         POST /internal/insights/backfill
```

The last two are not timers. `outbox/drain` runs one relay pass and returns what
is left, so a script can loop until its own event is handled rather than sleep
and hope — added in P4.8's audit after a walk reported a round-up that "never
arrived" while the relay was working through 2,698 rows queued by integration
runs. `insights/backfill` categorises a user's existing movements, which is a
migration-time job: the relay files everything from the moment the feature
exists, so only history needs filling and only once.

**The voucher, remittance and savings jobs sweep at boot**; the rest do not, and
`payouts` most deliberately of all. A queued batch is money about to leave
somebody's account, and starting one milliseconds into a deployment — possibly
with several instances racing — is the wrong instinct. Savings is the mirror
image and sweeps for the same reason payouts does not: accrual credits money
*to* people, its interval is the longest here at ten minutes, and every posting
is keyed on its date so catching a weekend up at boot is free. Direction of the
money is what separates the two calls. All of it is pinned in
`__tests__/jobs.spec.ts` so nobody "fixes" either for consistency.

**None of them takes a `now` parameter**, and that is deliberate rather than an
oversight. A caller who could claim it was next year would fire every future
schedule, expire every outstanding voucher and refund them all — each exactly
once, each correctly, and every unused gift in the platform destroyed.
Exactly-once is not the same as safe.

## What exists today (P3.3 – P3.7)

| Endpoint | Purpose |
|---|---|
| `GET /payments/resolve?handle=` | Turn an @tag / email / phone into a named recipient |
| `POST /payments/p2p` | Send money to another FinFusion user. Requires `Idempotency-Key` |
| `GET /payments/:id` | One payment, visible only to its sender or recipient |
| `POST /payments/request` | Ask one or more people for money |
| `POST /payments/split` | Split a bill — shares derived from the total, never typed |
| `GET /payments/requests` | Requests I sent, or was asked to pay (cursor-paginated) |
| `POST /payments/requests/:id/pay\|decline\|cancel\|remind` | Settle, refuse, withdraw, nudge |
| `GET /payments/recents\|favorites` | Who I actually pay |
| `GET /transfers/bank/my-iban` | My virtual IBAN, issued on first ask |
| `POST /transfers/bank/title-fetch` | Resolve an IBAN to its account holder |
| `GET /transfers/bank/quote` | Both rails priced side by side, fee and ETA |
| `POST /transfers/bank` | Send to a bank account. Requires `Idempotency-Key` |
| `GET /transfers\|/transfers/:id` | My transfers, and one with its full timeline |
| `POST /links` | Create a payment link, fixed-amount or open |
| `GET /links\|/links/:id\|/links/:id/payments` | Mine, one, and who has paid it |
| `DELETE /links/:id` | Cancel it |
| `GET /links/:token` | **Public** — what the link is for |
| `POST /links/:token/pay` | **Public** — pay as a guest, capped |
| `POST /links/:token/pay-signed-in` | Pay while authenticated (runs the ordinary send path) |
| `POST /scheduled` | Create a recurring or future-dated payment. Requires `Idempotency-Key` |
| `GET /scheduled\|/scheduled/:id` | My schedules, and one with its next run |
| `GET /scheduled/:id/runs` | What it has done — fired, failed, and why |
| `PATCH /scheduled/:id` | Pause, resume, rename, bring the end date forward |
| `DELETE /scheduled/:id` | Cancel it. Payments already made stay made |
| `GET /activity` | Everything that happened to my money, newest first |
| `GET /activity/:id` | One movement, visible only to a party to it |
| `GET /activity/export` | My history as CSV, capped and formula-safe |
| `GET /activity/:id/receipt` | The PDF. `202` while it is being made, `409` if it never will be |

## Payment links and guest checkout

A link is a claimable intent. It can carry a fixed amount or leave the figure to
the payer — a tip jar and an invoice are the same object with and without that
field — and it is either one-time (closes on first payment) or reusable.

### Tokens are signed, and the token is not stored

`<base64url(v1.linkId.expiry)>.<base64url(HMAC-SHA256)>`, keyed on
`LINK_TOKEN_SECRET`, which has **no default anywhere in the code**. A shared
fallback would make every deployment that forgot to set one forgeable, and the
symptom — links that work — looks exactly like success.

The database stores the id and expiry, never the token: it is derived and
signed, so a database dump leaks nothing payable and there is no second value
that can drift from the row it names.

Signing buys something a long random id would not: `GET /links/t/:token` and its
pay route are the only **unauthenticated** endpoints in the system that touch
money, so they are the one place a stranger can generate database load at will.
A forged or expired token is rejected in microseconds, before any query. What
signing cannot do is revoke — a cancelled link's token still verifies, so status
is always re-checked in the database before money moves.

Every failure (forged, unknown, cancelled, expired, one-time already paid) is
the same 404. A visitor either can pay or cannot; which of five reasons applies
is not theirs to enumerate.

### Guest checkout is capped, and here is why

The guest path is **the only place in the system where value enters without a
corresponding debit from an existing account**. S9 sources it from
`ASSET:SYSTEM:CLEARING:GUEST:<asset>`, which stands for "received from outside"
and in production settles against real card or bank receipts. In the sandbox
nothing settles it, so uncapped it is a URL a stranger can mint balance with.

Hence `LINK_GUEST_MAX_AMOUNT` per payment, `LINK_GUEST_MAX_PER_HOUR` per link,
and a tighter route throttle on the pay endpoint than on the view.

A guest has no account for an `Idempotency-Key` to be scoped to, so the server
mints a `paymentId` and returns it; echoing it back makes a retry a replay
rather than a second payment.

A signed-in payer takes an entirely separate route and posts **S2** — an
ordinary transfer between two accounts, inheriting the full send path's risk
checks and crash recovery. Two routes rather than one endpoint that behaves
differently when a bearer token happens to be present: that is one refactor away
from letting a guest take the registered path, or the reverse.

## Bank rails

Two rails, both simulated (ADR-008). Instant is free, settles in seconds and
caps low; wire charges 25 bps (floored at a minimum), takes longer and carries
the amounts instant will not.

**Both rails post the same schemes** — S6 (hold the gross), then S7 (settle) or
S8 (return). Instant does not skip the hold. The extra entry costs nothing and
buys an identical audit trail, so reconciliation and the activity feed need no
special case for one rail.

The fee is recognised at **settlement**, never at initiation. A transfer that
never arrived costs the user nothing, which is why a return sends back the whole
gross including the fee.

### Forcing an outcome in the sandbox

Rail behaviour is a function of the beneficiary account, never random — a test
that fails one run in twenty is worse than no test.

| Beneficiary account ends in | What the rail does |
|---|---|
| `0000` | Accepts, then **returns** it |
| `9999` | **Rejects** it outright, before processing |
| anything else | **Settles** |

### Driving the machine

A one-second poller advances whatever is due. `POST /internal/rails/advance`
(internal key) is the seam a real webhook would use, and is what the tests and
verification scripts call so neither waits out an ETA.

Every transition is a conditional `UPDATE` on the expected current status, so a
duplicate callback, a retried queue message and two workers polling at once all
converge on one transition — the losers match zero rows.

## Scheduled payments

The only place in this service where money moves with nobody present. Everything
below follows from that.

### Exactly-once is a unique index, not a lock

`scheduled_runs` has `UNIQUE (schedule_id, occurrence)`. An executor claims an
occurrence by inserting that row; a second executor racing the same one gets a
constraint violation and stops. The advisory lock in `scheduler.jobs.ts` is an
**optimisation** — it stops N instances doing identical queries and losing
identical races. Remove it and every occurrence is still paid once; the system
just works harder. Anyone replacing it later needs to know they are changing
throughput, not safety.

The payment carries a second, independent guard: its idempotency key is
`schedule:<id>:<occurrence>`, so even if the run table were bypassed the ledger
would refuse the duplicate.

`occurrence` is the scheduled instant truncated to the minute. Two
recomputations of the same run differing by milliseconds would otherwise mint
two keys for one payment, and the unique index would accept both.

### Step-up is checked at creation, never at execution

Nobody is present when a schedule runs, so a re-authentication prompt is
unanswerable then. Simply skipping it would make "schedule it for a minute from
now" a way around a challenge that a single send of that size would face, so the
whole standing instruction is authorised once, up front. Tier limits and
velocity are still evaluated on **every** run — those protect against a
compromised account draining through an instruction authorised months ago.

### A rule, not a cron string

M03 §5 names the column `cron`. It stores a structured rule instead
(`{ freq, interval, hour, minute, timezone, weekday?, dayOfMonth?, month? }`)
because cron cannot express "the 31st, or the last day if the month is shorter":
`0 9 31 * *` simply does not fire in April, June, September or November. For a
rent payment that is a silently missed payment four times a year. Cron also has
no timezone, so a schedule survives neither a DST change nor a user who moves.

`recurrence.ts` is pure and separately tested (31 cases) — month-end clamping,
both DST edges, intervals, windows, occurrence keys.

A one-off runs at the instant asked for; `hour`/`minute` describe when in the day
a *repeating* rule fires and are ignored for `freq: 'once'`.

`maxOccurrences` counts **claimed runs**, not successes. It cannot read the
`occurrences` column at advance time — that is incremented after the payment
returns, while the advance deliberately happens before it, so every schedule
would get one run too many. Counting claims also keeps the dates predictable: if
a failure did not consume a slot, "twelve monthly instalments" would quietly run
into January whenever one month failed.

### Failure is louder than success

After `SCHEDULE_MAX_ATTEMPTS` the run is marked failed; after
`SCHEDULE_PAUSE_AFTER_FAILURES` consecutive failed occurrences the schedule is
paused and `pay.scheduled.failed` is emitted. A standing order against an
account that cannot pay should stop and say so, not retry monthly forever while
the user assumes it is handled. It is the only notification in the phase that
reports an *absence*, and the one that matters most.

Resuming recomputes the next run from *now*, so a schedule paused for three
months does not fire three months of back-payments the second it comes back.

### Driving it

`POST /internal/scheduler/run` (internal key) runs everything due, so tests and
verification scripts do not sleep through a tick. It takes **no `now`
parameter**: a caller who could claim it was next month would fire a year of a
monthly schedule in one request — every occurrence duly claimed, each exactly
once, and the account correctly drained. Exactly-once is not the same as safe.

## Activity and receipts

### The feed is a view, not a table

Three tables record money moving — `payments`, `transfers`, `link_payments` —
and a person thinks of all of them as one history. `GET /activity` is a UNION
over them rather than a fourth table written to by every path: a separate table
would be a second source of truth for events that already have one, and the day
it disagreed with `payments` there would be no way to say which was right.

Pagination therefore sorts across the union, so the cursor is `(occurred_at, id)`
and every branch of the query produces both.

**Direction is computed per viewer.** The same row is "sent" to one party and
"received" by the other; storing a direction would mean storing it twice, or
lying to one of the two people reading it. Fees follow the same logic — money
leaving costs the fee on top, money arriving has it deducted already.

**Both sides are always named**, as `from` and `to` with an `isSelf` flag, not as
a single "counterparty". Carrying only the other party reads fine in a list row
and is wrong everywhere else: a receipt could print one name and never say who
the second person was. `counterparty` survives only as a convenience for rows too
narrow for two names. A guest payer carries `detail: 'unverified'`, since the
name is self-declared and nothing should imply the platform checked it.

A signed-in payer's link payment is deliberately *not* listed: their money moved
through an ordinary payment which is already in the feed, and listing both would
show one movement twice.

### Receipts are generated after the fact, never during

M03 §13 budgets "P2P confirm <200 ms; receipt PDF async". Rendering inside the
send path would put object storage on the critical path of moving money — a slow
MinIO would start failing payments the ledger had already committed. So the
movement completes, `OutboxRelay` queues a row from the same event that drives
notifications, and a worker fills it in.

The endpoint is honest about the gap:

| Code | Meaning |
|---|---|
| `200` | The PDF, with `x-receipt-sha256` so the bytes can be checked |
| `202` | Being made. A normal state, not an error — `404` would tell the client to stop asking |
| `409` | Permanently failed. Without this a client polls forever for something that is never coming |

**One receipt per movement per party.** A receipt is a document written from
someone's point of view; a single shared PDF would say "you sent" to the person
who received the money.

Access is resolved through the *same* feed query that backs `GET /activity/:id`,
so there is one access rule for a movement and its receipt rather than two that
can drift — and that drift would be silent, since a receipt with the wrong rule
still downloads fine for its owner.

### The CSV export escapes for spreadsheets, not just for CSV

A payment note is attacker-controlled and lands in a file **the other party
opens**. Excel and Sheets treat a leading `=`, `+`, `-`, `@`, tab or CR as the
start of a formula, so a note reading `=HYPERLINK("http://evil","Click")` becomes
a live link in the recipient's spreadsheet. Those cells are prefixed with a
single quote, which spreadsheets read as "the rest is literal text".

RFC 4180 quoting is separate and also required: without it a comma in a note
splits the row and every column after it shifts, which corrupts a financial
record silently.

The export is capped at 5,000 rows and reports `x-export-rows` and
`x-export-truncated`, so the UI can say "your most recent 5,000" rather than
handing someone a quietly incomplete history. Unbounded, it would be a denial of
service any signed-in user could trigger by holding down a button.

### Two things written by hand, on purpose

**`storage/s3.client.ts`** speaks AWS Signature V4 with `node:crypto` and
`fetch`. `@aws-sdk/client-s3` brings a large dependency tree for three verbs, and
in a service that renders users' financial records every transitive dependency is
supply-chain surface. Given up: retries with jitter, multipart, streaming, the
credential-provider chain — none of which applies to a few kilobytes written
once. For anything larger the SDK is the right answer.

**`receipts/pdf.ts`** writes the PDF directly. A receipt is a fixed layout of
text and rules on one page; `pdfkit` and `puppeteer` solve a much more general
problem. The cross-reference table is the part that must be exact — offsets are
recorded while the body is assembled rather than recomputed, and tests assert
every entry lands on its object header and is exactly 20 bytes.

> **Limitation.** No font is embedded, so only the standard-14 fonts and
> therefore only Latin-1. Urdu and Arabic cannot render: `sanitise()` replaces
> them with a visible `?` rather than a broken glyph or a silent gap. The app is
> bilingual, so a localised receipt needs a TrueType subset. Tracked for P3.12.

## The send path

```
resolve → price → risk → persist intent → post to ledger → settle → emit
```

The intent row is written **before** the ledger call and only marked `settled`
after it returns. That ordering is what makes a crash survivable: a `pending`
row with no `entryId` is a question the retry path can answer by asking the
ledger about a deterministic key (`p2p:<paymentId>`), whereas posting first
would move money with no local record of why.

If the ledger says there are no funds, the payment is marked `failed`. If the
ledger is *unreachable*, the payment stays `pending` — the money may or may not
have moved, and guessing "failed" would be a lie the user would act on.

## Idempotency

`Idempotency-Key` is mandatory on `POST /payments/p2p`; there is deliberately no
server-generated fallback, because that would turn every network retry into a
second payment.

- Keys are unique **per sender** (`payments_idem_uq`), so two users choosing the
  same key cannot collide.
- A replay with the same body returns the original payment with `replayed: true`.
- A replay with a *different* body is `409 idempotency_conflict`. The fingerprint
  hashes the **resolved recipient id**, not the typed handle, so retrying with
  `@ali` after `ali@example.com` replays rather than conflicting.

## Risk: limits, velocity, step-up

Order is deliberate — limits first, then step-up. Asking someone for a TOTP code
and only then telling them the payment was never allowed is a bad experience,
and it teaches people to reach for their authenticator reflexively, which is the
habit phishing exploits.

- **Tier limits** (`policy/tier-limits.ts`): per-transaction, rolling 24h and
  rolling 30d ceilings, expressed in USD. An unknown tier resolves to `tier0`,
  never to unlimited.
- **Velocity**: a count cap per rolling hour, independent of value — the pattern
  that matters is many small sends in quick succession.
- **Step-up**: required for a send at or above `STEP_UP_USD_THRESHOLD`, *and* for
  the first payment to any new recipient regardless of size. The client obtains a
  short-lived token from `POST /api/v1/auth/step-up`.

Anything that cannot be evaluated **fails closed**. If the money service cannot
value the amount in USD, the send is refused: an unavailable risk check is not a
passed risk check.

## Why USD

Limits are stated once in USD rather than per asset because a per-asset table
across 34 assets would drift within a week. Valuation happens in the money
service (which owns the rate engine) at the *mid* rate — no spread, because this
is a risk measurement, not a price offered to anyone.

The USD value is **snapshotted onto the payment row** at send time, so rolling
windows are one `SUM` and a currency move cannot make yesterday's compliant
payment retroactively breach a limit.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PAYMENTS_SERVICE_PORT` | `3007` | |
| `MONEY_SERVICE_URL` | `http://localhost:3006` | Ledger + valuation + asset scales |
| `USER_PROFILE_SERVICE_URL` | `http://localhost:3004` | Recipient resolution |
| `NOTIFICATION_SERVICE_URL` | `http://localhost:3005` | Outbox sink |
| `INTERNAL_API_KEY` | `dev-internal-key` | Service-to-service key |
| `P2P_FEE_BPS` | `0` | Fee in basis points. Zero because an internal transfer costs the platform nothing |
| `STEP_UP_USD_THRESHOLD` | `1000` | USD major units |
| `VELOCITY_MAX_SENDS_PER_HOUR` | `20` | |
| `FX_RATE_CACHE_SECONDS` | `30` | Matches the FX quote TTL |
| `LINK_TOKEN_SECRET` | *none* | HMAC key for link tokens. No default on purpose |
| `LINK_DEFAULT_EXPIRY_DAYS` | `30` | |
| `LINK_GUEST_MAX_AMOUNT` | `500` | Per guest payment, in major units |
| `LINK_GUEST_MAX_PER_HOUR` | `20` | Per link |
| `RAIL_INSTANT_MAX_USD` | `1000` | Instant rails really do cap |
| `RAIL_WIRE_MAX_USD` | `100000` | |
| `RAIL_TICK_MS` | `1000` | How often the rail advancer looks for work |
| `SCHEDULER_TICK_MS` | `5000` | How often the executor looks for due schedules |
| `SCHEDULE_MAX_ATTEMPTS` | `3` | Attempts per occurrence before it is abandoned |
| `SCHEDULE_RETRY_BASE_SECONDS` | `60` | Base of the doubling backoff between attempts |
| `SCHEDULE_PAUSE_AFTER_FAILURES` | `3` | Consecutive failed occurrences before the schedule pauses |
| `S3_ENDPOINT` | `http://localhost:9000` | MinIO. `docker compose --profile infra up -d minio` |
| `S3_BUCKET` | `finfusion-local` | Shared bucket; receipts live under `receipts/<userId>/` |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | `finfusion` / `finfusion_dev_pw` | |
| `S3_TIMEOUT_MS` | `5000` | Short: a few kilobytes either arrive quickly or should be retried |
| `RECEIPT_TICK_MS` | `3000` | How often the receipt worker looks for queued work |
| `RECEIPT_MAX_ATTEMPTS` | `5` | Then the receipt is `failed` and the API says so |
| `RECEIPT_RETRY_BASE_SECONDS` | `10` | Base of the doubling backoff |

## Events

`pay.p2p.sent` on settlement, written to the outbox **in the same transaction**
as the status change, then drained by `OutboxRelay` to the notification service.
One event fans out to two notifications — the sender and the recipient need
different words, and a shared "money moved" message would read as nonsense to
one of them.

The payload conforms to the contract in `@finfusion/events`, which was written
in P3.1 *before* this producer existed. That ordering caught two real mistakes:
a missing `channel` field, and `amount` being emitted gross when the contract
specifies the net the recipient receives.

The service produces eight topics in total:

| Topic | When |
|---|---|
| `pay.p2p.sent` | A send settles |
| `pay.request.created` | Money is requested, or a bill split |
| `pay.request.reminded` † | A payee is nudged |
| `pay.link.paid` | A link is paid, guest or signed-in |
| `pay.scheduled.executed` | A standing order fires |
| `pay.scheduled.failed` † | One stops paying, after its retries |
| `transfer.bank.initiated` | A bank transfer leaves |
| `transfer.bank.status_changed` | The rail moves it |

† Additions beyond doc 13 §2, catalogued in `@finfusion/events` with the
reasoning inline rather than emitted uncatalogued, and flagged for the P3.12
audit. Both exist because the catalogue had a topic for the happy path and none
for the case the user actually needs to hear about.

Every topic is consumed by `OutboxRelay` — none is silently acked, which is
checked by a test per topic.

## Tests

```bash
npm test              # 355 tests
npm run test:coverage # 86.2% statements / 84.5% branches / 93.9% functions
```

Integration specs run against a real Postgres and real HTTP stand-ins for the
money and profile services — not stubbed client classes. The clients contain the
parts most likely to break in production (header wiring, status-code
translation, BigInt serialisation), and stubbing them would skip exactly the
code worth testing.

For the live end-to-end path (real gateway, real ledger, real notifications):

```bash
node scripts/verify-p2p.js        # 28 checks
node scripts/verify-requests.js   # 36 checks
node scripts/verify-transfers.js  # 43 checks
node scripts/verify-links.js      # 34 checks — guest checkout, end to end
node scripts/verify-schedules.js  # 27 checks — incl. 8 concurrent executors
node scripts/verify-activity.js   # 37 checks — feed + a PDF that really opens
```

These find things unit tests structurally cannot. The internal clients missing
their `/api/v1` prefix passed every unit test — the fakes served the bare paths —
and 404'd the moment it met the real stack. The exactly-once claim is likewise
only worth something when eight executors race the live endpoint while the
service's own timer is also ticking.

For demo data (four users, @tags, IBANs, address books):

```bash
node scripts/seed.js   # or: make seed
```
