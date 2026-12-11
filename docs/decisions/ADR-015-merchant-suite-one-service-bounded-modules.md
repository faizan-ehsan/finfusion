# ADR-015 — The merchant suite is one service with six bounded modules

**Status:** Accepted (P6.0, M06)
**Related:** ADR-009 (payments owns policy, ledger owns money), ADR-013 (the card
network simulator inside card-issuing), ADR-014 (settlement and reserves).

## Context

M06 §9 says "add merchant-acquiring / invoicing / subscriptions / settlement /
disputes + webhook + PDF workers", which reads like five deployables and two
workers. P06 §Outputs lists the same five as separate headings.

Read as bounded contexts, they are. Read as deployables, they are one: every
one of them reads and writes the same merchant, the same payments and the same
per-payment buckets (ADR-014 §5).

- An **invoice** is paid by a **payment**; its partial-payment tracking is a sum
  over payments.
- A **subscription** cycle is a **payment**; dunning retries a **payment**.
- **Settlement** walks **payments** due today and draws on their remainders.
- A **dispute** freezes a **payment's** remainders and returns them to the same
  buckets.
- **Webhooks** are emitted by all five.

Five services would each need that data, so either they share one schema —
which this codebase has refused everywhere, for the reason ADR-013 gives — or
they copy payments across service boundaries and keep the copies correct, which
is a distributed transaction on every refund.

## Decision

**One service, `services/merchant`, owning the `merchant` schema, with six
modules** that mirror M06's list and talk to each other only through their
services' public methods:

| Module | Owns |
|---|---|
| `acquiring` | merchants, team, API keys, checkout sessions, payments, orders, refunds, customers, links, POS |
| `webhooks` | endpoints, deliveries, the signing, retry, dead-letter and replay |
| `invoicing` | invoices, items, templates, reminders, the PDF |
| `subscriptions` | plans, subscriptions, cycles, dunning |
| `settlement` | settlement runs, reserve release, statements, balances, withdrawals, debts |
| `disputes` | disputes, evidence, the freeze and its resolution |

The PDF and webhook "workers" are jobs inside the service, on the leader lock
every other worker in the platform uses (P5.10's `AdvisoryLock`).

### What stays outside, and how it is reached

| Need | Owner | How |
|---|---|---|
| KYB | identity-kyc (business cases, the admin KYB queue already exist) | The owner's business case; an internal read of its status |
| Money | money (the ledger) | S21–S30 through `/internal/ledger/entries` |
| Card payments | card-issuing | An **acquirer** caller on the card network (ADR-013 §2 named the place) |
| Tier limits for wallet payments | payments (ADR-010) | An internal record of each wallet payment, counted in `outbound_usd` |
| Activity feed | payments | The same record, shown in the customer's activity |
| Notifications | notification | The outbox relay, as every service |

## Consequences

- One process and one schema for the whole suite, which matters on a laptop
  already running eight Node services.
- The modules can be split later along the table above without changing a
  schema boundary between them — the split is a deployment decision, not a data
  migration. That is the test of whether the boundaries are real, and the
  module rule (no reaching into another module's tables) is what keeps it true.
- M06 §9's list is satisfied as bounded contexts; the deviation is in how many
  processes run them, and it is recorded here and in the service README.

## Alternatives considered

- **Five services.** Rejected for the shared-data reason above.
- **Putting merchants in payments.** Rejected: payments is already the largest
  service in the repo (1,018 tests) and owns the customer's side of money; the
  acquirer's side is a different actor with a different auth model (API keys,
  HMAC, webhooks) and deserves its own boundary.
