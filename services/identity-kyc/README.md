# Identity & KYC service (M01)

Port **3003**. Verification cases, document and liveness checks, and the **tier**
every limit in the product is judged against.

## Why the rest of the system cares

`tier-internal.controller.ts` answers one question — *what tier is this user?* —
and the answer decides how much money they can move. `RiskService` in payments
reads it on every send, bill, remittance and payout.

**It fails closed.** An unreachable KYC service resolves to `tier0`, the most
restrictive tier, so an outage stalls transactions on limits rather than letting
unverified money through. That is the correct direction and it is deliberate.

The other direction of that same rule cost a real defect: the payout worker has
no JWT, passed `undefined` for the tier, and `RiskService` read absent as
`tier0`. **Every payout item was judged against a $500 daily cap** regardless of
who sent it, so a verified business running payroll had it refused on the first
few rows — and the reconciliation report blamed the recipients. Nothing in the
suite caught it; a live walk did, on the first run. `tierOf` is now called once
per chunk and passed explicitly.

## What is here

| Directory | What it owns |
|---|---|
| `kyc/` | Cases, document upload, quality checks, liveness, submit, status |
| `gateways/` | The verification simulator — deterministic outcomes, published triggers |
| `events/` | `kyc.approved`, `kyc.rejected`, and the tier change that follows |
| `admin-kyc.controller.ts` | The reviewer console's queue, approve and reject |

Approval also triggers sandbox demo funding through the money service — which is
**one grant per user** and cannot be repeated. Scripts that spend sandbox money
have to account for that; `verify-phase4-acceptance.mjs` picks the seeded account
with the most balance and reports a shortfall as a precondition rather than a
product failure.

## Simulation is published, not hidden

The gateway's triggers are documented and surfaced in the admin console rather
than buried in the source, on the same principle as the biller and operator
simulators: a tester should be able to force a rejection without reading code.

## Running it

```
pnpm build
powershell -File scripts/restart-all.ps1
```

## Verifying it

```
pnpm --filter @finfusion/identity-kyc test
```

There is no standalone KYC walk script. The tier this service hands out is
asserted from the other side instead — `scripts/verify-phase4-acceptance.mjs`
moves money through limits that only hold if the tier resolved correctly, which
is the property that actually matters downstream.
