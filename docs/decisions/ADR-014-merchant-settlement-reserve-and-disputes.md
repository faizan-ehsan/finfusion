# ADR-014 — Merchant settlement: fees by method, T+2, a 10% rolling reserve, disputes that freeze

**Status:** Accepted (P6.0, M06)
**Related:** ADR-006 (minor units), ADR-009 (payments owns policy, ledger owns
money), ADR-012/013 (cards), `docs/posting-schemes.md` §3f (S21–S30).

> **On the number.** `roadmap/phases/P06-merchant-suite.md` Definition of Done
> asks for "ADR-010 (settlement/reserve)". ADR-010 has been
> `outbound-limits-single-source` since Phase 4. This is the fourth phase to hit
> the collision; the mapping was recorded in `docs/known-gaps.md` before P6.1
> wrote a line.

## Context

M06 turns FinFusion into an acquirer: customers pay merchants, the platform
keeps a fee, holds some of the money against refunds and chargebacks, and pays
the rest out on a schedule. Every one of those is money semantics, and the
Shared Context Block says those are asked, not assumed. They were asked at the
start of Phase 6; this records the answers and the two decisions that followed
from them.

## Decision

### 1. The four answers from the project owner

| Question | Answer |
|---|---|
| Merchant fee | **By method**: FinFusion wallet 1.5%; FinFusion card 2.9% + 0.30 |
| When merchants are paid | **T+2** |
| Reserve | **10% of gross**, rolling, released **90 days** after each payment |
| Disputes | **Freeze** the disputed amount at open; on **loss** repay the customer and charge a **15.00** dispute fee; on **win** release it, no fee |

Wallet payments are priced below card payments because they cost less: no
network, no chargeback exposure through a scheme, and the money never leaves the
ledger. That is also why PayPal prices its own balance below cards.

### 2. Refunds return the fee in proportion

A full refund leaves the merchant exactly where they were before the payment.

The alternative — the merchant keeps paying the fee on a refunded payment, as
Stripe does — has a consequence that decided it: a full refund needs *more* than
the payment put into the merchant's buckets (net + reserve = gross − fee). A new
merchant with nothing yet settled could not refund their first customer in full.
Refunds are the most important thing a merchant does for a customer, and a rule
that blocks the first one is the wrong rule for a platform with no bank account
to debit.

### 3. A lost dispute is repaid like a refund, plus the dispute fee

The proportional processing fee comes back from income and the 15.00 is the
penalty. Consequently the **fee is never frozen** — the platform already holds
it — and the freeze covers exactly what the payment put into the merchant's
buckets. One rule for "money going back to a customer", whether the merchant
chose it or lost it.

### 4. A dispute is never refused for lack of funds

The freeze takes what the merchant has and records the rest as unfrozen. On
loss the customer is repaid in full regardless: the shortfall comes from
`EXPENSE:SYSTEM:LOSSES:DISPUTES` and becomes a merchant **debt**, recovered from
the next settlements before anything is paid out (S23). An unpayable dispute fee
is a debt too.

A refund, by contrast, *is* refused when the merchant cannot cover it: it is the
merchant's choice and the platform does not lend for it.

### 5. Buckets per payment, not per merchant

Each payment records what it put into pending and reserve and what is left of
each. Refunds and freezes draw on **that payment's** remainder first. The result
is an invariant settlement can rely on: the merchant's `PENDING_SETTLEMENT`
balance always equals the sum of the unsettled remainders of their payments, and
the same for `RESERVE`. A gate checks it.

### 6. Time runs faster in the sandbox

`MERCHANT_SANDBOX_DAY_SECONDS` (default **60**) is the length of a "day" for
settlement and reserve release. T+2 is two minutes and the 90-day reserve an
hour and a half, so the demo can show a payment settle and a reserve release in
one sitting. Production sets it to 86 400. It is one number, read in one place,
and every date the service shows is computed from it — so a statement never
claims "T+2" for money that moved in two minutes without saying so.

### 7. Test mode moves nothing

`ffk_test_` keys run the whole API — sessions, charges, refunds, signed
webhooks — and post nothing to the ledger. Live keys (`ffk_live_`) exist only
after KYB approval. This is the sandbox playground (merchant portal #31) and what
"gates live keys" (#1) means.

## Consequences

- Every merchant money movement is one of S21–S30, and each has a worked example
  in §3f that its template's unit test reproduces to the cent.
- Two gates follow from §5: pending and reserve balances in the ledger equal the
  per-payment remainders, per merchant and asset.
- Settlement statements show gross, fees, reserve held, reserve released,
  refunds, dispute freezes and debt recovered — each traceable to one entry.
- The sandbox clock is visible on every settlement date in the portal.

## Alternatives considered

- **Fee kept on refund (Stripe).** Rejected for the reason in §2.
- **Reserve taken at settlement instead of at payment.** Rejected: a payment
  refunded or disputed before settlement would have no reserve behind it, which
  is precisely when a reserve is needed.
- **Negative merchant balances.** Rejected: the ledger's I4 forbids a negative
  liability and that rule is worth more than the convenience. Debts are explicit
  rows with an explicit recovery path instead.
