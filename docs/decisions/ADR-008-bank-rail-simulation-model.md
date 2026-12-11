# ADR-008 — Bank rail simulation model

**Status:** Accepted (M03 / P3.5)
**Related:** ADR-006 (minor units), ADR-009 (payments owns policy)

> **Numbering note.** M03 §12 calls for "ADR-007 (rail simulation)". ADR-007 was
> already taken by the live-balance transport decision in M02, so the rail model
> takes the next free number. The module doc's numbering is treated as prose.

## Context

M03 requires two outbound rails — a RAAST-style domestic instant transfer and a
wire (ACH/SEPA/SWIFT-style) — with title fetch, realistic delays and fees, and a
status machine that can end in `returned`. There is no real bank to connect to,
so all of it is simulated. The question is *how faithfully*, and where to spend
the fidelity budget.

Three properties are in tension:

- **Realism** — a demo should look like a bank transfer, not a state field being
  flipped.
- **Determinism** — a test that fails one run in twenty is worse than no test,
  and a demo that fails in front of an examiner is worse than no demo.
- **Speed** — a real wire takes hours. Nobody waits out a twelve-hour demo.

## Decision

### 1. Failures are keyed on the beneficiary account, never random

The obvious simulation of a returned wire is a probability. It is also the wrong
one: it makes every assertion about the return path flaky, and it means the
`returned` branch is exercised only sometimes — which is exactly backwards,
because that branch is the one carrying the refund logic.

Instead the outcome is a pure function of the beneficiary IBAN, the way payment
sandboxes have used magic card numbers for decades:

| Account number ends in | Rail behaviour |
|---|---|
| `0000` | Accepted, then **returned** by the beneficiary bank |
| `9999` | **Rejected** outright, before processing |
| anything else | **Settles** normally |

Anyone can produce a return on demand; nobody produces one by accident; the
assertion "this wire is returned" holds on every run forever. The triggers are
documented in the service README and surfaced in the API, so a user of the
sandbox does not have to read the source to find them.

### 2. Time is compressed, and configurable to zero

Instant settles in ~2 s, a wire moves to `processing` after ~4 s and settles
~12 s later. Every interval is an environment variable, so the integration
suite sets them all to zero and drives the machine with explicit calls rather
than sleeping. A test that waits twelve seconds is a test people stop running.

### 3. IBANs are real, in the only sense that matters

Check digits are computed with ISO 7064 MOD-97-10 rather than stubbed. It would
have been quicker to emit `PK00FINF` plus a random number, but then every
external validator — and every reviewer who pastes one into a checker — would
immediately see the accounts are fiction. Structurally valid identifiers can be
tested against real client libraries; invalid ones can only be tested against
themselves. The suite validates six published IBANs from outside this codebase
to prove the implementation is the standard and not a private convention.

A user's IBAN is derived from a hash of their user id, so it is stable across
re-issues, and non-sequential so it does not leak how many users exist.

### 4. Title fetch is stable per account

An external account's holder name is derived from the IBAN, so the same account
always reports the same name. A randomly generated name would defeat the entire
purpose of the feature: title fetch exists so a sender can notice that the
account they typed belongs to someone they did not mean, and a name that changes
between the confirmation screen and the send confirms nothing.

The server also re-checks the name at initiation against `confirmedTitle`. Without
that, title fetch is decorative — a client could display one name and submit a
different account, which is the substitution the control exists to prevent.

### 5. Both rails post the same posting schemes

Instant settles almost immediately, so it is tempting to skip the hold and post
a single entry. Both rails run S6 (hold) then S7 (settle) instead. The extra
entry costs nothing and buys an identical audit trail, so reconciliation, the
activity feed and the admin ledger explorer need no special case for one of the
two rails. This was fixed in `docs/posting-schemes.md` §3b before either rail
existed.

### 6. The advancer is a poller, and that is not the important part

P03 asks for "rail callbacks via queue". There is no external rail to call back,
so a one-second poller asks the database what is due and moves it. An internal
`POST /internal/rails/advance` endpoint exists as the seam a real webhook would
use, and the verification scripts drive that rather than waiting.

What makes this replaceable is not the transport but the idempotency: **every
transition is a conditional `UPDATE` on the expected current status**. A
duplicate webhook, a retried queue message, and two workers polling at once all
converge on one transition, because the losers match zero rows. The ledger keys
are idempotent too, so this is belt and braces on the one operation where being
wrong means money moves twice.

Swapping the poller for a real queue is therefore a deployment change, not a
rewrite.

## Consequences

**Accepted.** The simulator cannot reproduce failure modes it has no trigger for
— a partial settlement, a rail that pays out a different amount, a settlement
that arrives before the acknowledgement. Reconciliation records exist and are
deliberately stored separately from our own postings, so M13 can compare two
independent accounts of the same event; today they always agree, because one
system produces both.

**Accepted.** Compressed timings mean the system never experiences a wire that
is pending for a day, so anything that would only break under a long pending
window is untested.

**Gained.** The return path is exercised on every test run rather than
statistically, and can be demonstrated on demand.

**Gained.** Because failures are addressable, the *user-facing* behaviour of a
returned transfer — the full gross including the fee coming back, the
notification that leads with "nothing was charged" — is verifiable rather than
aspirational.
