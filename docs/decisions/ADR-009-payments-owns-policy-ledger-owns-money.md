# ADR-009 — The payments service owns policy; the ledger owns money

**Status:** Accepted (M03 / P3.3)
**Supersedes:** nothing
**Related:** ADR-005 (isolation), ADR-006 (minor units). ADR-008 (rail simulation)
is reserved for P3.5 and not yet written — M03 §12 calls it "ADR-007", but that
number is already taken by the live-balance transport decision, so the rail
model takes the next free one.

## Context

M03 introduces the first service other than `money` that causes money to move.
That raises a boundary question that will only get harder as M04–M15 add more
movers (crypto, cards, merchant settlement, agent cash-in): **who is allowed to
write to the ledger, and who decides whether a movement is permitted?**

Three shapes were available.

1. **Payments writes ledger tables directly.** Fastest path, no network hop.
2. **Money grows a `POST /payments/p2p` endpoint.** One service, no hop either.
3. **Payments composes the movement and posts it through money's internal
   endpoint.** One hop per send.

## Decision

Option 3, with a hard rule and a shared package.

**The rule.** The `money` service is the only writer of ledger tables. Every
other service describes a movement and posts it through
`POST /api/v1/internal/ledger/entries`, which re-validates balance, positivity,
per-asset totals and the overdraft guard on every entry.

**The package.** `@finfusion/ledger-kit` holds the chart-of-accounts code
builders and the canonical posting schemes (S1–S9), plus the exact minor-unit
arithmetic. Both `money` and `payments` import it; neither owns a private copy.

## Why not option 1

The ledger's guarantees — per-asset balance (I1), strictly positive postings
(I2), no overdraft, idempotent replay, advisory-lock serialisation on hot
accounts — are enforced *in the posting path*. A second writer that skipped that
path would mean the invariants hold only for movements the money service happens
to originate. The invariant job would then detect drift after the fact, which is
useful for alarming and useless for prevention.

## Why not option 2

Because "may Alice send Bob $2,000 right now?" is not a ledger question. It
depends on Alice's KYC tier, what she has already sent in the last 24 hours, how
many payments she has made in the last hour, whether she has ever paid Bob
before, and whether her token carries a recent step-up. None of that is
knowable from a chart of accounts, and pushing it into the money service would
make the ledger the place where product policy accumulates — which is how a
double-entry core stops being reviewable.

The split we settled on:

| Question | Owner |
|---|---|
| Is this movement *permitted*? | payments |
| Is this movement *balanced and affordable*? | money |
| What does it *cost*? | payments (fee policy) |
| What are the *account codes and legs*? | `@finfusion/ledger-kit`, shared |

## Consequences

**Accepted cost.** One HTTP hop on the send path. Measured locally at ~3–6 ms,
against an M03 §1 budget of 200 ms for P2P confirm. Two further hops (recipient
resolution, USD valuation) are cached — valuation for 30 s per asset, asset
scales for the process lifetime — so a steady-state send makes one call.

**Accepted cost.** Partial failure is now possible: the intent row can exist
while the ledger call is in flight. Handled by writing the intent *first*, using
a ledger idempotency key derived from the payment id (`p2p:<paymentId>`), and
leaving the row `pending` when the outcome is genuinely unknown. A retry with
the same client key resumes rather than starting a second payment. This is
tested directly ("resumes a payment left pending by an unreachable ledger,
without double-posting").

**Gained.** The overdraft guard and idempotency are enforced once, in one place,
for every service that will ever move money — including the ones not written
yet. When M07 adds crypto withdrawals, it inherits them by construction rather
than by remembering to.

**Gained.** Extracting `ledger-kit` removed the duplication risk before it
existed. The alternative — payments building account-code strings itself —
would have put `LIABILITY:USER:${id}:${asset}:AVAILABLE` in two files, and the
first divergent edit would have broken the per-asset balance invariant silently.

**Deferred.** The hop is HTTP today. When the event backbone comes online
(M13/M14) the same composition can be published rather than posted, without
changing any caller: `toWireEntry()` already produces a transport-neutral shape.
