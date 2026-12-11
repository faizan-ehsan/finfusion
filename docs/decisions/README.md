# Architecture decision records

One file per significant decision: context, decision, consequences, alternatives
(doc 14 §6). A decision that changes later gets a new record that names the one it
replaces; the old record stays, with its status updated.

| ADR | Decision | Module | Status |
|---|---|---|---|
| [001](ADR-001-rust-for-performance-engines.md) | Rust for the performance-critical engines | M00 | Accepted (used from Phase 8) |
| [002](ADR-002-database-migration-tool.md) | Database migration tooling | M00 | Accepted, refined by 023 |
| [003](ADR-003-session-strategy.md) | Short JWT access tokens, rotating opaque refresh tokens, five-minute step-up | M01 | Accepted |
| [004](ADR-004-kyc-tiers-and-limits.md) | KYC tiers and the limits they unlock | M01 | Accepted |
| [005](ADR-005-isolation-and-hot-account-strategy.md) | Ledger isolation and hot-account strategy | M02 | Accepted |
| [006](ADR-006-money-representation-minor-units.md) | Money as integer minor units | M02 | Accepted |
| [007](ADR-007-live-balance-transport.md) | Live balances over SSE, not WebSocket | M02 | Accepted |
| [008](ADR-008-bank-rail-simulation-model.md) | Bank rail simulation model | M03 | Accepted |
| [009](ADR-009-payments-owns-policy-ledger-owns-money.md) | Payments owns policy; the ledger owns money | M03 | Accepted |
| [010](ADR-010-outbound-limits-single-source.md) | Every outbound movement is counted in one place | M04 | Accepted |
| [011](ADR-011-payout-batching.md) | A payout batch is a scheduling construct, not a payment | M04 | Accepted |
| [012](ADR-012-card-vault-and-tokenization.md) | Card vault: field-level AES-256-GCM and a token that is not a PAN | M05 | Accepted |
| [013](ADR-013-card-network-simulator-inside-card-issuing.md) | The card network simulator lives inside card-issuing, behind a flag | M05 | Accepted |
| [014](ADR-014-merchant-settlement-reserve-and-disputes.md) | Merchant settlement: fees, T+2, 10% rolling reserve, disputes that freeze | M06 | Accepted |
| [015](ADR-015-merchant-suite-one-service-bounded-modules.md) | The merchant suite is one service with six bounded modules | M06 | Accepted |
| [016](ADR-016-merchant-portal-in-the-web-app.md) | The merchant portal lives in the web app, at `/m` | M06 | Accepted |
| [017](ADR-017-merchant-request-signing-and-webhook-format.md) | Merchant request signing and the webhook signature format | M06 | Accepted |
| [018](ADR-018-credit-score-v0.md) | Credit score v0: a transparent rule-based score | M07 | Accepted |
| [019](ADR-019-engagement-service-agents-rewards-statements-loans.md) | Agents, rewards, statements and nano-loans in one engagement service | M07 | Accepted |
| 020 | Admin audit hash-chain | M13 | Reserved by the roadmap, not written |
| 021 | Flutter state and navigation | M14 | Reserved by the roadmap, not written |
| 022 | — | — | Unused |
| [023](ADR-023-drizzle-orm-for-service-persistence.md) | Drizzle ORM and postgres.js for service persistence | M01 | Accepted (refines 002) |
| [024](ADR-024-local-runtime-and-deferred-platform-pieces.md) | Local runtime, and the platform pieces deferred to later modules | M00 | Accepted |

## Numbering

Take the next free number above the highest one in this table. Before writing one,
search the roadmap for `ADR-0`: the module documents pre-register some numbers (020,
021), and four phase plans in a row proposed a number that was already taken (see
the "ADR number" notes in `docs/known-gaps.md`).
