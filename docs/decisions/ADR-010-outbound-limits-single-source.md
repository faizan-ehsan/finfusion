# ADR-010 — Every outbound movement is counted in one place

**Status:** Accepted (M04 / P4.3)
**Supersedes:** nothing
**Related:** ADR-009 (payments owns policy). Doc 16 §9 (tiered limits enforced
everywhere).

**Numbering note.** P04 §Docs asks for "ADR-008 (payout batching)". ADR-008 is
already the bank rail simulation model, and the phase plans number ADRs by intent
rather than by what is allocated — the same collision ADR-009 records. Payout
batching therefore becomes **ADR-011**, after this one.

## Context

`RiskService` enforces the tier limits from doc 16 §9: a per-transaction
ceiling, a rolling 24-hour total, a rolling 30-day total, and an hourly count.
It also decides when to demand step-up, one of whose triggers is "first payment
to this counterparty".

All four questions were answered by querying `payments.payments`. That was
correct in M02, when an internal P2P send was the only way value left an
account.

It stopped being correct in M03 and nothing said so. Bank transfers live in
`payments.transfers`; a wire is invisible to a query that reads `payments`. M04
adds bills in `payments.bills`, and this phase alone will add top-ups,
donations, vouchers, remittances and mass payouts.

The consequences were not cosmetic:

- **The daily cap did not apply to two thirds of the ways money leaves.** A
  tier-0 user who had spent their whole $500 allowance on P2P was refused the
  next P2P dollar and could still wire out anything under the rail cap. The
  limit looked enforced, was enforced, and enforced nothing on the largest
  outbound path in the product.
- **Every bank beneficiary was permanently a first-time recipient**, because the
  counterparty column being compared belonged to a table transfers never write.
  Step-up on every send to an account paid weekly is friction that teaches
  people to clear step-up reflexively — the exact habit phishing exploits.

Nothing failed. Every test passed. The gap was invisible precisely because each
subsystem's own tests were green.

## Decision

**One view, `payments.outbound_usd`, is the only thing the limit and
counterparty checks read.** It unions every table that records value leaving a
user's wallet, projecting a fixed shape: `source, id, user_id, counterparty_id,
usd_minor, created_at`.

Three consequences follow, and each is the point:

1. **Which statuses count is decided per source, in the view.** A returned bank
   transfer does not consume a daily allowance — the money came back, and
   holding it against someone would punish them for the bank's decision. A
   merely *fetched* bill has moved nothing. A pending P2P has committed the
   money and counts. These are different answers and they belong beside the
   union that needs them, not in one shared list that has to be true of all
   three.

2. **The counterparty is stored, not derived.** The "have you paid them before"
   check keys on a pseudo-user id hashed from the IBAN, or from biller and
   reference (`policy/counterparty.ts`). Recomputing that in SQL would be a
   second implementation of one hash, which is how its cousin broke. Services
   write what they already computed; the view reads it. Rows written before this
   ADR have `NULL`, which never matches — an old transfer counts as no prior
   payment rather than as the wrong one.

3. **Adding a movement type is a schema change, and a test enforces it.**
   `outbound-usd.int.spec.ts` fails when a table in the `payments` schema
   carries `usd_minor` and is absent from the view, unless it appears in a
   `NOT_OUTBOUND` list with a written reason. Today that list holds exactly one
   entry: `payment_requests`, which asks someone else for money and moves none —
   counting it would double every settled request and charge the requester for
   money they received.

## Alternatives considered

**Add a UNION branch to each of the three queries.** Rejected: three places to
remember is what produced the gap, and P4 adds five more movements. The next
person to forget would be doing exactly what M03 did, and nothing would tell
them.

**An `outbound_movements` table every path writes to.** Genuinely better in one
respect — a single insert point cannot be forgotten the way a view join can. It
was rejected for now because it requires every existing path to write to a
second table inside its own transaction, which is a change to money-moving code
paths that are correct today, in service of a property the view plus its test
already gives. If a later phase finds the view too slow, this is the migration
to make; the view's shape was chosen to be the table's shape.

**Compute the counterparty hash in SQL with `pgcrypto`.** Rejected: two copies
of a keyed derivation that must agree exactly, forever, with no test able to
prove they do for inputs nobody has tried.

## Consequences

- Bills, transfers and P2P now share one allowance. A user who pays a large bill
  has less headroom for a wire that day. This is the intended behaviour and it
  is a **behaviour change** from M03 — the limits are tighter than they were,
  because they were not being applied.
- Rows written before migration 0009 have no counterparty, so a beneficiary paid
  before this change is treated as new once more. Erring toward one extra
  step-up is the right direction to err.
- Every future outbound movement (M05 cards, M06 merchant settlement, M07 agent
  cash-out, M09 on-chain withdrawal) must either join the view or declare itself
  out with a reason. The test will not let it be neither.
