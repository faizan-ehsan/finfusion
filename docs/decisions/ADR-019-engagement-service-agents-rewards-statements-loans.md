# ADR-019 — Agents, rewards, statements and nano-loans: one engagement service, and its money rules

**Status:** Accepted (P7.0, M07)
**Related:** ADR-006 (minor units), ADR-009 (payments owns policy, ledger owns
money), ADR-010 (outbound limits, one source), ADR-015 (the merchant suite as one
service), ADR-016 (the merchant portal in the web app), ADR-018 (credit score
v0), `docs/posting-schemes.md` §3g (S31–S42).

## Context

P07 names four parts: **mobile-money-agents**, **rewards-referral**,
**reporting-statements v1** and **nano-loan + credit score v0**. Doc 07 draws
them as one box (`mobile-money-agents / rewards-referral / statements /
nano-loan`). Every one of them moves money, and the Shared Context Block says
money semantics are asked, not assumed. They were asked at the start of Phase 7;
this records the answers, the decisions that follow from them, and the shape of
the code.

## Decision

### 1. One service, four modules — `services/engagement`, port 3010

The same reasoning as ADR-015 for the merchant suite. The four parts share
everything a service boundary would duplicate: the same users, the same PKR
wallets, the same sandbox clock, one outbox, one set of ledger templates, one
reviewer list. Splitting them would buy four deployments and the cross-service
calls between them (a loan's eligibility reads the same wallet history a
statement prints), and nothing a module boundary does not already give.

Inside the service each part is its own module with its own tables and its own
public surface — `agents/`, `rewards/`, `statements/`, `loans/` — and the
credit score sits behind one interface (`CreditScorer`) so M12's model can
replace it without the loans module changing (ADR-018).

### 2. The owner's answers

| Question | Answer |
|---|---|
| Agent fees | Cash-in **free**; FinFusion pays the agent **0.5%**. Cash-out **1.5%**, minimum **Rs 15**; **agent 60% / super-agent 10% / FinFusion 30%** |
| Currency and limits | **PKR only**. **Rs 50,000** per operation; **Rs 100,000** per customer per day; inside the customer's KYC tier limits |
| Rewards | Cashback **10%** on bills, max **Rs 200** each, budget **Rs 100,000**. Referral inviter **Rs 200 / 300 / 500** (1st–4th, 5th–9th, 10th on), new user **Rs 100**, after KYC + a first payment ≥ **Rs 500**. Points **1 per Rs 100**, **10 points = Rs 1**, redeem from **500** |
| Nano-loan | **Rs 1,000–25,000** by score; **30 days**, **2 installments**; **5% flat**; **Rs 100** late fee; **default + write-off 30 days after the due date**; no new loan until repaid |

### 3. Decisions that follow from them

- **A super-agent's 10% stays with FinFusion when there is no super-agent.**
  The agent's share is 60% either way; an agent outside a network does not earn
  more than one inside it.
- **The daily limit is per direction.** Rs 100,000 of cash-in and Rs 100,000 of
  cash-out per customer per day, each counted separately — cash-in and cash-out
  are different risks (one brings cash in, one takes it out), and summing them
  would let a customer's deposits block their withdrawals.
- **Cash-out goes through payments' outbound limits** (ADR-010), exactly as a
  merchant payment does: one source of truth for what a customer may send out.
  *(Corrected in P7.2.)* This ADR first said a cash-in is "checked against the
  tier's balance ceiling"; the platform has no balance ceiling — ADR-010's tier
  limits are outbound only — so a cash-in is held to the per-operation and
  per-day limits above, and **both directions require the customer to be KYC
  tier 1 or above**, read live from identity-kyc.
- **Every cash operation needs the customer's one-time code.** The agent enters
  the customer's phone or @tag and the amount; the customer receives a six-digit
  code (in their inbox and by push, category `security` so it cannot be muted)
  and reads it to the agent; nothing posts until the code matches. Five
  minutes, five tries, three codes per operation, stored only as a hash salted
  with the operation's id. The code is sent directly, never through the outbox,
  so no durable copy of it exists outside the customer's own inbox.
- **Commission is its own bucket.** `LIABILITY:AGENT:<id>:PKR:COMMISSION`
  beside the float, so a float reconciliation is about cash only.
- **Points are a liability from the moment they are earned** (S37). A point is a
  promise of money; booking it only at redemption would hide what FinFusion owes
  and make the admin's "points liability" a report rather than a balance.
- **Points do not expire.** Nothing in P07 asks for expiry, and an expiry rule
  is a money rule; it is not invented here.

### 4. A loan is a receivable, not a reduction of equity

Doc 10 sketches disbursement as `DR EQUITY:SYSTEM:LENDING_POOL`. That records
the money as gone, with nothing saying anyone owes it back: the ledger could not
tell an outstanding loan from a donation, and a write-off would have nothing to
write off. Instead:

- **Disbursement** debits `ASSET:SYSTEM:LOANS_RECEIVABLE:PKR` (S39) — principal
  only, so its balance is always the outstanding principal, which the service
  checks.
- **The 5% charge and late fees are income when collected** (S40), not at
  disbursement: a charge on a loan that defaults was never earned.
- **Default** writes the remaining principal off to
  `EXPENSE:SYSTEM:LOSSES:LOANS:PKR` (S41); repaying afterwards credits the same
  account back (S42).
- **The lending pool is a limit, not an account**: `LOANS_POOL_LIMIT`
  (default Rs 5,000,000) caps the receivable. A loan that would take it over is
  refused as unavailable, not as ineligible.

### 5. Where the screens live

- **The agent portal is `/a/*` in `apps/web`**, beside the merchant portal at
  `/m` and for ADR-016's reasons: one design system, one i18n, one auth.
- **The agent's phone screens are in the same Flutter app**, in an agent mode
  that only an approved agent sees. The screens doc calls the agent app
  "mobile-first (Flutter) with a web portal mirror"; M07 §3's "Flutter later"
  predates the Shared Context's rule that every module ships web and mobile.

### 6. Time runs faster in the sandbox

`ENGAGEMENT_SANDBOX_DAY_SECONDS` (default **60**), like the merchant service's
clock (ADR-014 §6): a 30-day loan is due in 30 minutes and defaults 30 minutes
later, so the whole lifecycle can be demonstrated. Statements use the real
calendar — a statement is a document about real dates.

### 7. Settled in the Phase 7 audit (after `v0.7.0`)

The audit read P07, M07 §1–§12, doc 11 and the screens docs against the tree
and found decisions that had been made in code without being written down,
and requirements that had not been built. What was decided:

- **The data model, against doc 11 and M07 §5.** Doc 11 lists `agents,
  agent_float, agent_transactions, commissions, campaigns, cashback_grants,
  referrals, loyalty_points, promo_codes, missions, statements, loans,
  loan_schedule, credit_scores` in schemas `agent` and `growth`. Built: one
  `engagement` schema (§1: one service owns it), and

  | Doc 11 / M07 | Here | Why |
  |---|---|---|
  | `agent_float` ("ledger account + mirror table") | no table: `LIABILITY:AGENT:<id>:PKR:FLOAT` in the ledger, read live | A mirror is a second copy of a balance that can disagree with the first. The Shared Context's rule is that value lives in the ledger; every report reconciles against it instead (agent #9, admin #51) |
  | `commissions` | columns on `agent_transactions` (`commission_minor`, `super_commission_minor`, beside `fee_minor`) and `LIABILITY:AGENT:<id>:PKR:COMMISSION` | A commission is part of the operation that earned it, posted in the same entry (S31, S32); a separate row could exist without its operation |
  | `cashback_grants` | `reward_grants` | Cashback, referral, promo and mission rewards are one kind of thing — money from a campaign's budget (S36) — with one budget check |
  | `loyalty_points` | `points_transactions` | The points *balance* is the ledger's (S37/S38); the table is the history of earning and redeeming |
  | `loan_schedule` | `loan_installments` | Same content (installment, due, paid); named for what a row is |

  `docs/erd-m07.md` draws every table as built.
- **`MobileMoneyGateway`** (M07 §1, doc 07's simulation gateways) is the port
  through which a cash operation's one-time code reaches the customer:
  `agents/mobile-money.gateway.ts`, bound to `SandboxMobileMoneyGateway`
  (the in-app inbox and push). An operator's SMS/USSD channel or switch is a
  provider binding, not a change to `CashService`. The money never crosses it.
- **The monthly statement run** (M07 §1, §9): `jobs/statements.job.ts`, once a
  month has closed (Pakistan time), makes the statement of every wallet that
  moved in it, in batches, resumably (`statement_runs`, migration 0006), never
  over a statement the person already made. On-demand statements are
  unchanged.
- **A feature flag on lending** (Shared Context: "feature flags for risky
  features"): `ENGAGEMENT_LOANS_ENABLED=false` stops new loans (eligibility
  says `lending_paused`; `POST /loans` answers 503) while open loans repay and
  the jobs run on time.
- **An early write-off takes two reviewers** (admin #53: "write-offs
  (approval)"): one asks with a note, a different one approves, and only then
  does S41 post — the four-eyes rule campaigns already had. The automatic
  write-off 30 days after the due date is unchanged: it is the owner's rule
  (§2), not a reviewer's decision.
- **The referral programme is not edited in the campaign manager.** Admin #52
  says "create/edit cashback/referral campaigns"; the referral tiers are the
  owner's money rule (§2) and configuration, so the console creates and edits
  cashback and promo campaigns, and can pause, resume or end the seeded
  referral campaign, but not change what a referral pays.

## Consequences

- The ledger gains one owner shape (`LIABILITY:AGENT:<id>:PKR:FLOAT|COMMISSION`)
  and system accounts named in §3g; `parseAccountCode` admits the agent shape as
  strictly as the merchant one.
- Rewards react to events other services already publish (`bill.paid`,
  `pay.p2p.sent`, `merchant.payment.succeeded`, `identity.kyc.approved`): those
  relays gain the engagement service as a destination. *(As built in P7.3.)*
  Payments and merchant forward `bill.paid`, `topup.completed`, `pay.p2p.sent`
  and `merchant.payment.succeeded` from their outboxes with a loop of their
  own (`forwarded_at`, `forward_attempts`), so one row's two destinations are
  retried apart; rows already in the outbox were marked forwarded, so rewards
  begin with events after the migration. Identity-kyc has no relay, so a
  referral reads the friend's tier live when their payment arrives instead of
  waiting for `identity.kyc.approved`.
- **Points and cashback are earned on spend — bills, top-ups, shops — not on a
  transfer to a friend** (P7.3). Two people sending the same money back and
  forth would otherwise earn on every lap. The owner's answer says "1 point
  per Rs 100" without naming the movements; this reading is the configuration
  default (`REWARDS_SPEND_METRICS`) and is flagged for the owner to confirm. A
  P2P payment still counts as a referral's first payment and for missions.
- Every number in §2 is a default in the service's configuration, so changing a
  rate is a configuration change, not a code change — but it is still a money
  rule, and a change is asked first.
