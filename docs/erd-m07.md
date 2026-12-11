# Agents and engagement — entity relationships (M07)

<!-- erd-schema: services/engagement/src/db/schema.ts -->

Doc 14 §5 asks every module for an ERD. This is the engagement service's: the
`engagement` Postgres schema, **23 tables** across migrations `0001`–`0006`
(`services/engagement/src/db/migrations`). `scripts/verify-docs.mjs` checks
that every table `schema.ts` declares appears below.

How to read it:

- Only keys and the columns that explain a relationship or a rule are drawn;
  every column is in `services/engagement/src/db/schema.ts`, and the CHECK
  constraints (the money invariants) are in the migrations, which are the
  source of truth.
- A line is a **foreign key in the migration**. A column ending `_id` with no
  line points at another service (`owner_user_id`, `user_id`,
  `customer_user_id` → auth; `entry_id` → the money ledger;
  `source_id` → the payment, bill or top-up in payments or merchant).
  Services do not share tables, so those are ids, not constraints.
- Balances are **not stored here**. An agent's float and commission, a
  customer's wallet, the loans receivable and the points liability live in
  the ledger; these tables hold the operations and their state, and every
  report reconciles the two.
- Money columns are `numeric` **minor units** (`*_minor`), never floats.

---

## 1. Agents and their money operations

```mermaid
erDiagram
    agents ||--o{ agent_documents : "uploads"
    agents ||--o{ agent_transactions : "performs"
    agents |o--o{ agents : "parent_agent_id (super-agent)"

    agents {
        uuid id PK
        uuid owner_user_id "one agent per person"
        text agent_code UK "what the customer is told"
        text status "invited draft pending approved rejected suspended"
        text kind "agent | super_agent, set by the reviewer"
        uuid parent_agent_id "the super-agent, if any"
        uuid decided_by "never the owner"
    }
    agent_documents {
        uuid id PK
        uuid agent_id FK
        text kind "cnic_front cnic_back shop_photo"
        text file_key "object storage"
    }
    agent_transactions {
        uuid id PK
        uuid agent_id FK
        text kind "float_topup float_distribute float_recall cash_in cash_out settlement"
        text status "pending awaiting_otp posted failed expired canceled"
        numeric amount_minor
        numeric fee_minor
        numeric commission_minor
        uuid super_agent_id FK "earns 10% of a cash-out fee"
        uuid counterparty_agent_id FK "the other end of a float move"
        uuid customer_user_id
        text otp_hash "sha-256 of the code, salted by id"
        int otp_attempts "five, then locked"
        uuid entry_id "the S31-S35 ledger entry"
        timestamptz feed_recorded_at "payments told"
    }
```

## 2. Rewards: campaigns, grants, points, referrals, promo codes, missions

```mermaid
erDiagram
    campaigns ||--o{ reward_grants : "pays"
    campaigns ||--o{ promo_codes : "funds"
    promo_codes ||--o{ promo_redemptions : "redeemed as"
    missions ||--o{ mission_claims : "claimed as"

    campaigns {
        uuid id PK
        text code UK "the ledger context of its expense account"
        text kind "cashback referral mission promo"
        text status "draft pending_approval active paused ended"
        text trigger "bill_paid topup merchant_payment"
        int percent_bps
        numeric max_per_grant_minor
        numeric budget_minor
        numeric spent_minor "never above the budget"
        uuid approved_by "never the author"
    }
    reward_events {
        uuid event_id PK "the source event: a resend is a no-op"
        text topic
        uuid user_id
        text metric "bill topup merchant p2p cash_in"
        numeric amount_minor
        timestamptz processed_at
    }
    reward_grants {
        uuid id PK
        uuid campaign_id FK
        uuid user_id
        text kind "cashback referral_inviter referral_invitee promo mission"
        text source_id "unique per campaign and source"
        numeric amount_minor
        text status "pending posted failed"
        uuid entry_id "S36"
    }
    points_transactions {
        uuid id PK
        uuid user_id
        text kind "earn | redeem"
        int points
        numeric value_minor
        uuid entry_id "S37 | S38"
    }
    referral_codes {
        uuid user_id PK
        text code UK
    }
    referrals {
        uuid id PK
        uuid inviter_user_id
        uuid invitee_user_id UK "invited once"
        text status "pending | rewarded"
        timestamptz qualified_at
    }
    promo_codes {
        uuid id PK
        uuid campaign_id FK
        text code UK
        numeric reward_minor
        int max_redemptions
        int redeemed_count
        timestamptz expires_at
    }
    promo_redemptions {
        uuid id PK
        uuid promo_id FK
        uuid user_id "once per code"
    }
    promo_attempts {
        uuid id PK
        uuid user_id
        text code "wrong tries, for the hourly limit"
    }
    missions {
        text code PK
        text metric
        int target
        text period "once | week"
        int reward_points
        numeric reward_minor
    }
    mission_claims {
        uuid id PK
        text mission_code FK
        uuid user_id
        text period_key "unique with user and mission"
    }
```

## 3. Statements and loans

```mermaid
erDiagram
    loans ||--o{ loan_installments : "is repaid in"
    loans ||--o{ loan_repayments : "receives"
    credit_scores |o--o{ loans : "score_id (the score lent against)"

    statements {
        uuid id PK
        uuid user_id
        text kind "monthly tax_summary proof_of_funds"
        text asset
        text period
        numeric opening_minor
        numeric closing_minor
        text verification_code UK "a proof-of-funds letter's PF-YYYY-NNNN"
        text file_key "the PDF in object storage"
    }
    credit_scores {
        uuid id PK
        uuid user_id
        int score "300-850"
        text band "ineligible A-E"
        jsonb features "the facts it was computed from"
        jsonb factors "every factor and its points"
        text version "v0-rules"
    }
    loans {
        uuid id PK
        uuid user_id "one open loan, by a partial unique index"
        text status "pending active overdue repaid defaulted recovered failed"
        numeric principal_minor
        numeric charge_minor "5% flat"
        numeric late_fee_due_minor
        numeric written_off_minor
        uuid score_id
        int day_length_seconds "the sandbox clock"
        uuid entry_id "S39"
        uuid writeoff_entry_id "S41"
        uuid write_off_requested_by "an early write-off asked for; another reviewer approves (0006)"
    }
    loan_installments {
        uuid id PK
        uuid loan_id FK
        int seq "1 | 2"
        timestamptz due_at
        text status "due overdue paid written_off"
    }
    loan_repayments {
        uuid id PK
        uuid loan_id FK
        numeric principal_minor
        numeric charge_minor
        numeric late_fee_minor
        boolean after_write_off "S42 instead of S40"
        uuid entry_id
    }
```

## 4. The monthly statement run (migration 0006)

```mermaid
erDiagram
    statement_runs {
        text period PK "YYYY-MM, a closed month"
        text cursor "the last ledger account code done (keyset)"
        int generated
        int skipped "a statement the person had already made"
        int failed
        timestamptz finished_at "a finished month is never run again"
    }
```

`statement_runs` has no foreign key: a run makes `statements` rows through the
same code a person's request uses, and the wallets it visits come from the
ledger (`/internal/ledger/active-wallets`).

## 5. What every service has

```mermaid
erDiagram
    api_idempotency {
        uuid user_id PK
        text route PK
        text key PK
        text fingerprint "the same key with a different body is refused"
        jsonb response
    }
    audit_log {
        bigserial id PK
        text subject_kind
        text subject_id
        text actor_kind
        text actor_id
        text action
    }
    outbox {
        bigserial id PK
        text topic
        jsonb payload
        timestamptz published_at "the relay's mark"
        int attempts
    }
```
