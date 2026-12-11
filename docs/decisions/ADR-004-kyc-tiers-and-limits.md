# ADR-004 — KYC tiers and the limits they unlock

- **Status:** Accepted (written up in the Phase 0–7 audit; the tiers shipped in P1.5–P1.7)
- **Module:** M01 Identity & Trust (§12: "ADR-004 (KYC tiers & limits table)")
- **Source of truth:** `services/identity-kyc/src/kyc/tier.ts` (`TIER_LIMITS`),
  served to clients by `GET /api/v1/kyc/tiers` and to services by
  `GET /internal/kyc/tier`

## Context

Regulators (SBP's branchless-banking tiers, FATF risk-based CDD) expect what an
account can do to grow with what is known about its holder. The product needs
the same thing for a simpler reason: a new user should be able to look around
and receive money before they have photographed an ID, and should not be able
to move large sums before they have.

## Decision

Four tiers. Limits are integer minor units of USD-equivalent; each product
converts and enforces them per asset (ADR-010 makes the payments service the
single place outbound limits are checked).

| Tier | Label | Unlocked by | Daily out | Monthly out | Max balance | Review |
|---|---|---|---:|---:|---:|---|
| `tier0` | Unverified | Sign-up + verified email/phone | 0 | 0 | 5,000.00 | — |
| `tier1` | Verified | ID (CNIC or passport) + selfie liveness | 1,000.00 | 10,000.00 | 50,000.00 | Automatic |
| `tier2` | Fully verified | Tier 1 + proof of address | 25,000.00 | 250,000.00 | 1,000,000.00 | Compliance reviewer |
| `business` | Business (KYB) | Incorporation, UBO declaration, director ID | 100,000.00 | 5,000,000.00 | 50,000,000.00 | Compliance reviewer |

- **Tier 1 is automatic** in the sandbox (`AUTO_APPROVE_TIER1`) when the
  document passes the quality check, liveness passes and the sanctions screen is
  clear; a sanctions hit routes the case to the review queue instead.
- **Tier 2 and business always go to a person.** The decision
  (`POST /admin/kyc/cases/:id/decision`, `@Audited('kyc.case.decided')`) is
  approve, reject, or request more information, with a reason for the last two.
- **Approval emits `identity.kyc.approved`** (rejection, `identity.kyc.rejected`). Money consumes
  it to fund the sandbox demo balance (posting scheme S1); payments asks
  `GET /internal/kyc/tier` for the user's tier when it checks a send against
  limits (ADR-010).

## Consequences

- Limits live in one TypeScript record, read by the KYC service and published
  to everything else through the two endpoints above. Changing a limit is a
  code change reviewed like any other money rule ("ask before deciding anything
  affecting money semantics"). Moving the table into the database, so an
  operator can change it without a deploy, is deliberate later work.
- The numbers are sandbox values chosen to make the demo exercise every tier;
  they are not a compliance recommendation. A production deployment sets them
  with its compliance officer and regulator.
- Personal data extracted from documents is stored encrypted (AES-256-GCM field
  encryption) and shown back to the owner only; reviewers see document state and
  risk score, not the raw images, in this sandbox.

## Alternatives considered

- **Two tiers (unverified / verified):** simpler, but forces either a high
  ceiling on lightly-verified accounts or a review for every user.
- **Per-product limits defined in each service:** each would drift; one table
  read by everyone is what keeps "you can send 1,000 today" true everywhere.
