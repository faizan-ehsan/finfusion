# engagement — agents, rewards, statements, nano-loans (M07)

Port **3010**. One service with four bounded modules (ADR-019): the agent cash
network, rewards and referrals, statements, and nano-loans with a credit score
(ADR-018). Every money movement is one of the posting schemes **S31–S42**
(`docs/posting-schemes.md` §3g), posted through the money service's internal
ledger API — this service never holds a balance of its own.

## What is built

| Sub-phase | What | Where |
|---|---|---|
| P7.0 | The money rules, asked of the owner first: S31–S42, ADR-018, ADR-019; ledger-kit's agent accounts and `engagementTemplates` | `packages/ledger-kit`, `docs/` |
| P7.1 | The service; the agent network: applying (details, three papers, the agreement, a verified identity), the reviewer's decision, suspension, a super-agent's network of sub-agents, float top-up from the owner's wallet (S33) and float moved down or up the network (S34) | `agents/`, `jobs/agents.job.ts`, migration 0001 |
| P7.2 | Cash at the counter: cash-in (S31) and cash-out (S32) authorised by the customer's one-time code; the fee split; the customer's limits and feed in payments; settlement (S35); the settlement report and reconciliation; dashboard, commissions, customers, reports, CSV | `agents/cash.service.ts`, `agents/agent-reports.service.ts`, migration 0002 |
| P7.3 | Rewards: cashback campaigns (S36), loyalty points (S37/S38), referrals with tiers, promo codes with abuse limits, missions with weekly streaks, the campaign manager with four eyes; events forwarded from payments and merchant | `rewards/`, `jobs/rewards.job.ts`, migration 0003 |
| P7.4 | Statements: the monthly e-statement per wallet (PDF, from the ledger), the tax-year summary (PDF and CSV), the proof-of-funds letter with a public verification reference | `statements/`, migration 0004; money `/internal/ledger/statement`, `/wallet-summary` |
| P7.5 | Nano-loan and credit score v0 (ADR-018): eligibility with every factor, S39 out, two installments, S40 repayments, overdue with the late fee, default and write-off (S41), repayment after default (S42); the portfolio with the receivable reconciled | `loans/`, `jobs/loans.job.ts`, migration 0005 |
| P7.6–P7.7 | The screens on this service: the web agent portal `/a` (16), the Grow pages, the console (admin #50–54); the phone's agent app and Grow tab, with response types held to the service (`views/wire-views.ts`) | `apps/web`, `apps/mobile` |
| Audit | After `v0.7.0`, against every binding document: the list envelope on seven lists, the `MobileMoneyGateway` port, the monthly statement run, the lending flag, the four-eyes early write-off, the rewards series (ADR-019 §7) | `agents/mobile-money.gateway.ts`, `jobs/statements.job.ts`, migration 0006 |
| P7.8 | The close-out: the Grafana dashboard, k6 for the cash-in confirmation (p95 239 ms), the acceptance walk, sequence diagrams, ERD, threat model; the confirmation's activity-feed notice moved after the answer | `docs/demos/phase-7.md` |

## Endpoints (JWT)

| Route | What |
|---|---|
| `GET /agents/me` | Your agent account or application; once approved, its float and commission |
| `POST /agents/onboard` | Start or edit your application |
| `POST /agents/onboard/documents` | One paper: `cnic_front`, `cnic_back`, `shop_photo` (PDF/PNG/JPEG, ≤ 4 MB, sniffed) |
| `GET /agents/onboard/documents/:id` | Your paper, as an attachment |
| `POST /agents/onboard/submit` | `{ agreementAccepted: true }` — needs every detail and paper, and KYC tier 1 or above |
| `POST /agents/onboard/decline` | Decline a super-agent's invitation |
| `POST /agents/float/topup` | S33, from your own PKR wallet — **step-up, Idempotency-Key required** |
| `GET /agents/transactions` | Your money operations (list envelope; `kind`, `status`, cursor) |
| `GET /agents/network` | A super-agent's sub-agents with float and commission |
| `POST /agents/network/invite` | Invite a person (by @tag, email or phone) to apply as your sub-agent |
| `POST /agents/network/:subAgentId/float` | S34 — `distribute` or `recall` — **step-up, Idempotency-Key required** |
| `GET /agents/network/:subAgentId/transactions` | One sub-agent's operations |
| `GET /agents/customers/lookup?customer=` | Before serving: the customer's masked name ("Ayesha K.") and whether they can be served |
| `POST /agents/cashin` · `POST /agents/cashout` | `{ customer, amount }` — starts the operation and sends the customer a six-digit code — **Idempotency-Key required** |
| `GET /agents/cash/:id` | One cash operation: waiting, posted (the receipt), or how it ended |
| `POST /agents/cash/:id/confirm` | `{ code }` — the money moves — **Idempotency-Key required** |
| `POST /agents/cash/:id/resend` · `…/cancel` | A fresh code (three at most), or cancel while waiting |
| `GET /agents/dashboard` | Float, today's cash-in/out and commission, alerts |
| `GET /agents/commissions` | Commission earned (own and network), breakdown, a 30-day projection |
| `GET /agents/customers` | Customers served, by masked name |
| `GET /agents/reports?days=` · `GET /agents/transactions/export` | Day-by-day series; every operation as CSV |
| `GET /agents/settlement` | The settlement report and the reconciliation |
| `POST /agents/settlement` | S35: all commission and any float `{ float }` to your wallet — **step-up, Idempotency-Key required** |

## Rewards (JWT)

| Route | What |
|---|---|
| `GET /rewards` | The hub: live campaigns, what you earned by kind, your points and their value |
| `GET /rewards/grants` · `GET /rewards/points` | Every reward paid to you; every point earned and redeemed (list envelope) |
| `GET /rewards/series?days=30` | What you earned, day by day — the rewards chart (M07 §2) |
| `POST /rewards/redeem` | `{ points }` — S38, from 500, ten points = Rs 1 — **Idempotency-Key required** |
| `GET /missions` · `POST /missions/:code/claim` | Progress, claimable, weekly streaks; claim a prize — **Idempotency-Key required** |
| `GET /referrals` · `POST /referrals/apply` | Your code, link, tiers, earnings, invited friends; apply a friend's code (before your first payment) |
| `POST /promo/redeem` · `GET /promo/history` | Redeem a code — **Idempotency-Key required**; your redeemed codes |

Platform side: `/admin/campaigns` (list, detail with ledger spend, create a cashback
or promo draft, edit, submit, **approve — by someone other than its author**,
reject, pause, resume, end) and `/admin/rewards` (the points liability reconciled
against `LIABILITY:SYSTEM:LOYALTY_POINTS:PKR`, campaign spend, missions and their
claims, promo codes — create, disable, enable).

**Where rewards come from.** Payments and merchant forward `bill.paid`,
`topup.completed`, `pay.p2p.sent` and `merchant.payment.succeeded` from their
outboxes to `POST /internal/rewards/events` — a second destination with its own
columns and retry (`EngagementForwarder` in each), so a reward is never lost to
a notification failing, nor a notification repeated because of a reward. Each
event is stored once by its id; processing is idempotent per grant
(`campaign, user, source`) and per points row, and the job retries anything an
outage interrupted.

| Rule | Where |
|---|---|
| Cashback: % of the payment, capped, from the campaign's budget (reserved under a row lock; partial when the budget is nearly spent; the campaign ends itself when it runs out); category and per-person limits | `RewardsService.cashback`, `RewardLedger.reserve` |
| Points: one per whole Rs 100 on bills, top-ups and shops (`REWARDS_SPEND_METRICS`) — not P2P | `pointsFor` |
| Referral: inviter Rs 200 / 300 / 500 by how many came before, friend Rs 100, once the friend is KYC tier 1 and pays Rs 500+ in PKR | `ProgramsService.qualifyReferral` |
| Promo: tier 1+, once per code per person, 3 per 30 days, 5 wrong codes an hour, the code's cap and expiry | `ProgramsService.redeemPromo` |
| Missions: counted from the stored events (cash-ins from the agent operations); once, or once a Pakistan week with a streak | `ProgramsService.missions` |

## Statements and loans (JWT)

| Route | What |
|---|---|
| `GET /statements` | Your statements and letters; the last 12 months and 3 tax years you can ask for |
| `POST /statements/generate` | `{ asset, month: 'YYYY-MM' }` — the e-statement: opening, every posting with a running balance, closing (the current month is "to date") |
| `POST /statements/tax-summary` · `GET /statements/tax-summary.csv` | `{ asset, year }` — the tax year 1 July–30 June, by kind of movement, across every sub-account |
| `POST /statements/proof-of-funds` | `{ asset, purpose?, addressee? }` — verified customers; available and savings; a `PF-XXXX-XXXX` reference |
| `GET /statements/verify/:code` | **Public** — is this letter real, and what did it say (the holder's name masked) |
| `GET /statements/:id/download` | The PDF, owner only |
| `GET /loans/eligibility` | Your score v0, every factor, your band and limit, the offer and an example schedule |
| `POST /loans` | `{ amount, acceptTerms: true }` — S39; **403 when ineligible**, with the factors — **Idempotency-Key required** |
| `GET /loans` · `GET /loans/:id` | Your loans; one with its schedule, what is owed and the repayments |
| `POST /loans/:id/repay` | `{ mode: 'installment' | 'full' }` — S40, or S42 after a default — **Idempotency-Key required** |

Platform side: `/admin/loans` (the portfolio — counts, lent, owed, written off,
the pool, and `ASSET:SYSTEM:LOANS_RECEIVABLE:PKR` reconciled against every open
loan's principal), `/admin/loans/:id`, `POST /admin/loans/:id/write-off` (asks to write an
overdue loan off early, with a note; never your own), `…/write-off/approve` (a
*different* reviewer approves, and S41 posts) and `…/write-off/cancel`, and
`/admin/loans/score-config` (ADR-018's table, read-only).

**Loan time is sandbox time** (ADR-019 §6, ADR-018 §5): a day is 60 seconds, so
installments fall due at 15 and 30 minutes, the late fee is added once an
installment passes its date, and a loan still owing principal is written off an
hour after it was taken. The score's history windows use the same clock.

## The reviewers (`/admin/agents`)

`GET /admin/agents?status=pending` (the queue, oldest first), `GET /admin/agents/:id`,
`GET /admin/agents/:id/transactions`, `GET /admin/agents/:id/documents/:docId`,
`GET /admin/agents/:id/settlement` (the agent's reconciliation),
`POST /admin/agents/:id/decide` (`approve` as `agent` or `super_agent`, or
`reject` with a note), `POST …/suspend` (with a note) and `…/reinstate`.
Reviewers are `PLATFORM_REVIEWER_IDS` until M13; never the applicant, never the
applicant's own super-agent.

## How a money operation runs

A row is written `pending`, the entry is posted with a key derived from the row
(`agent-float-topup:<id>`), then the row is marked `posted`. A ledger refusal
(I4: not enough float or wallet) marks it `failed` and is the answer. An outage
leaves it `pending`; `AgentsJob` re-posts it after 30 s with the **same key**, so
a request that timed out after the ledger wrote is completed, never repeated.

## Cash at the counter (P7.2)

```
start ──► awaiting_otp ──(right code)──► pending ──(ledger)──► posted
              │   └─(5 wrong codes / cancel)─► canceled          │
              └─(5 minutes)─► expired          (refused) ──► failed
```

- **The code.** Six digits from the CSPRNG, sent straight to the customer's
  inbox and push (`agent.cashin_code` / `agent.cashout_code`, category
  `security`) — never through the outbox, which would keep a copy. Stored only
  as `sha256(id:code)`. Five minutes, five tries, three codes per operation.
- **Checked before any code is sent:** the agent is approved and active; Rs
  50,000 per operation; the customer is not the agent's owner and is KYC tier 1
  or above (read live); for a cash-in, the float covers it; Rs 100,000 per
  customer per Pakistan day **per direction**, counting operations still
  waiting (under a per-customer advisory lock).
- **A cash-out** then goes through payments' tier limits — amount and fee
  together (`POST /internal/agent-cash/cash-out/authorize`) — before the row
  becomes `pending`; a row the job finds `pending` has always passed them.
- **The fee:** 1.5%, at least Rs 15; agent 60%, super-agent 10% (FinFusion's
  when there is none), FinFusion the rest — `cashOutSplit()`.
- **The customer's feed** is payments' (`agent_cash` in their activity, a
  receipt, `transfer` in insights). `feed_recorded_at` marks when payments was
  told; the job tells it anything it missed, and tells it to release a
  cash-out's hold however the operation ended.

**The reconciliation** (`GET /agents/settlement`) sums every posted operation
the agent ever had into the float and commission they imply — top-ups,
cash-outs and float received in; cash-ins, float given and float settled out;
commission earned, own and network, less commission settled — and sets them
beside the ledger's balances. `matches` is false only if something moved the
accounts outside the agent's operations, or one is still in flight
(`inFlight`).

## Events

`agent.status_changed` (invited, approved, rejected, suspended, reinstated) and
`agent.float.transferred` — both declared additions to the catalogue — and the
catalogued `agent.cashin.completed`, `agent.cashout.completed` (the customer is
told), `agent.settled` (the owner is told), `cashback.granted` and
`referral.completed` (both friends are told), `loan.disbursed`, `loan.repaid`
and `loan.defaulted` (the borrower is told), relayed to the notification
service as templates in English and Urdu.

## Observability (M07 §9)

`/metrics` (Prometheus scrapes it on 3010) and the Grafana dashboard
**FinFusion — Agents and engagement (M07)**
(`infra/docker-compose/grafana/dashboards/engagement.json`). Its top row is the
three signals M07 §9 names: agent float health (the total float, and how many
agents are too low to serve), cashback spend, and the loan default rate. Below:
operations by kind and outcome, the cash confirmation's p95 against the 300 ms
budget (`finfusion_engagement_cash_confirm_seconds`), rewards and points, open
loans by state, the outbox, and statements made — by kind, and whether a person
asked or the monthly run made it (`finfusion_engagement_statements_total`). No
series carries an agent, customer or loan id.

Load: `node scripts/k6-agent-bench.mjs && k6 run k6/agent-cash-in.js` — a fresh
approved agent serves a customer for 45 s; the threshold is the confirmation's
p95 < 300 ms through the gateway.

## Configuration

| Variable | Default | Why |
|---|---|---|
| `ENGAGEMENT_SERVICE_PORT` | `3010` | |
| `ENGAGEMENT_SANDBOX_DAY_SECONDS` | `60` | A loan "day" in the sandbox (ADR-019 §6) |
| `AGENT_CASHIN_COMMISSION_BPS` … `AGENT_DAILY_PER_CUSTOMER_MINOR` | ADR-019 §2 | The owner's numbers; a change is a money rule, asked first |
| `PLATFORM_REVIEWER_IDS` | empty | Who approves agents until M13 |
| `ENGAGEMENT_LOANS_ENABLED` | `true` | The flag on lending: `false` stops new loans; open loans still repay |
| `STATEMENTS_MONTHLY_ENABLED` · `STATEMENTS_BATCH` | `true` · `25` | The monthly statement run and how many wallets a pass makes |

**In `staging` and `production` the service refuses to start** on a development
internal key, a development S3 secret, an empty reviewer list, or (production)
a day that is not 86 400 seconds (`deploymentProblems()`).

## Tests

`pnpm --filter @finfusion/engagement-service test` — unit specs, the
controllers' wiring (`__tests__/controllers.spec.ts`), and every module against
real Postgres (its own database, `finfusion_engagement_test`) with HTTP
stand-ins for money, identity-kyc, user-profile, payments, notification and
object storage: agents, cash, rewards, statements, loans, and the plumbing —
idempotency, the outbox relay, the workers
(`__tests__/integration/platform.int.spec.ts`), the monthly statement run.
136 tests; coverage 90.37% of lines, with an 80% threshold the run fails under
(`vitest.config.ts`).
