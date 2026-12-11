# Merchant suite — entity relationships (M06)

<!-- erd-schema: services/merchant/src/db/schema.ts -->

Doc 14 §5 asks every module for an ERD. This is the merchant service's: the
`merchant` Postgres schema, **40 tables** across migrations `0001`–`0010`
(`services/merchant/src/db/migrations`). `scripts/verify-docs.mjs` checks that
every table `schema.ts` declares appears below, so a table added without
updating this file fails the gate instead of quietly going undocumented.

How to read it:

- Only keys and the columns that explain a relationship or a rule are drawn.
  Every column, type and comment is in `services/merchant/src/db/schema.ts`; the
  CHECK constraints (the money invariants — e.g. a payment's
  `fee + reserve + net = amount`; refunds plus lost disputes never exceeding
  what was paid) are in
  the migrations, which are the source of truth.
- A line is a **foreign key in the migration**. A column ending `_id` with no
  line points at another service (`user_id`, `owner_user_id` → auth;
  `kyb_case_id` → identity-kyc; `entry_id` → the money ledger;
  `card_authorization_id`, `chargeback_id` → card-issuing). Services do not
  share tables (Shared Context: "database-per-service"), so those are ids, not
  constraints.
- Almost every row carries `mode` (`test` | `live`) and every query filters on
  it: test and live data share tables and never meet (ADR-015).
- Money columns are `numeric` **minor units** (`*_minor`), never floats.

---

## 1. The business, its people and its keys

```mermaid
erDiagram
    merchants ||--o{ merchant_ubos : "declares"
    merchants ||--o{ merchant_members : "has"
    merchants ||--o{ merchant_invites : "invites"
    merchants ||--o{ api_keys : "issues"
    api_keys |o--o| api_keys : "rotated_to"
    merchants ||--o{ audit_log : "records"
    merchants ||--o| checkout_settings : "brands"
    merchants ||--o| subscription_settings : "dunning"

    merchants {
        uuid id PK
        uuid owner_user_id "auth user"
        text display_name
        business_type business_type
        merchant_status status
        kyb_status kyb_status "not_started to approved"
        uuid kyb_case_id "identity-kyc case"
        timestamp live_enabled_at "live mode on, after KYB"
    }
    merchant_ubos {
        uuid id PK
        uuid merchant_id FK
        integer ownership_pct
    }
    merchant_members {
        uuid merchant_id FK
        uuid user_id "auth user"
        member_role role "one owner per business"
    }
    merchant_invites {
        uuid id PK
        uuid merchant_id FK
        member_role role
        invite_status status "one pending per invitee"
    }
    notification_prefs {
        uuid merchant_id
        uuid user_id
        text event_key
        boolean enabled
    }
    api_keys {
        uuid id PK
        uuid merchant_id FK
        key_mode mode
        text key_id UK
        text secret_enc "AES-256-GCM"
        text permissions
        text ip_allowlist
        uuid rotated_to FK
    }
    api_request_nonces {
        text nonce_hash PK "a signed request is accepted once"
        uuid api_key_id
        timestamp seen_at
    }
    audit_log {
        uuid id PK
        uuid merchant_id FK
        text actor_kind
        text action
    }
    outbox {
        uuid id PK
        text topic "platform events to notification"
        timestamp published_at
    }
    checkout_settings {
        uuid merchant_id PK, FK
        text accent_color
        integer session_ttl_minutes
    }
    subscription_settings {
        uuid merchant_id PK, FK
        integer retry_days
    }
```

## 2. Getting paid: checkout, payments, refunds, webhooks

```mermaid
erDiagram
    merchants ||--o{ customers : "knows"
    merchants ||--o{ checkout_sessions : "opens"
    merchants ||--o{ payments : "takes"
    merchants ||--o{ payment_links : "publishes"
    merchants ||--o{ payment_buttons : "embeds"
    merchants ||--o{ api_idempotency : "remembers"
    customers ||--o{ payment_mandates : "saves"
    customers ||--o{ checkout_sessions : "pays through"
    customers ||--o{ payments : "makes"
    checkout_sessions ||--o| payments : "completes as"
    payment_mandates ||--o{ payments : "charged on"
    payments ||--o{ refunds : "returned by"
    payments ||--o| orders : "fulfils"
    checkout_sessions ||--o{ orders : "from"
    merchants ||--o{ merchant_events : "emits"
    merchants ||--o{ webhook_endpoints : "subscribes"
    webhook_endpoints ||--o{ webhook_deliveries : "receives"
    merchant_events ||--o{ webhook_deliveries : "fans out to"
    webhook_deliveries |o--o{ webhook_deliveries : "replay_of"
    webhook_deliveries ||--o{ webhook_attempts : "tried"

    customers {
        uuid id PK
        uuid merchant_id FK
        key_mode mode
        uuid user_id "a FinFusion user, when known"
        text external_ref "the shop's id, unique per business"
    }
    payment_mandates {
        uuid id PK
        uuid customer_id FK
        payment_method method
        text card_token_enc "AES-256-GCM"
        mandate_status status
    }
    checkout_sessions {
        uuid id PK
        uuid merchant_id FK
        session_status status
        text source "checkout, api, link, button, pos, invoice, subscription"
        numeric amount_minor
        timestamp expires_at
    }
    payments {
        uuid id PK
        uuid merchant_id FK
        uuid session_id FK "one live payment per session"
        uuid customer_id FK
        uuid mandate_id FK
        uuid invoice_id FK
        uuid subscription_id FK
        uuid subscription_cycle_id FK
        uuid settlement_id FK
        uuid reserve_release_id FK
        payment_method method
        payment_status status
        numeric amount_minor "= fee + reserve + net"
        numeric fee_minor
        numeric reserve_minor
        numeric net_minor
        timestamp settle_after "T+2"
        timestamp reserve_release_after "90 days"
        uuid entry_id "ledger entry (S21 or S22)"
    }
    refunds {
        uuid id PK
        uuid payment_id FK
        refund_status status
        numeric amount_minor
        numeric from_reserve_minor
        numeric from_pending_minor
        numeric from_settled_minor
        uuid entry_id "ledger entry (S25)"
    }
    orders {
        uuid id PK
        uuid payment_id FK, UK
        uuid session_id FK
        fulfillment_status fulfillment_status
    }
    payment_links {
        uuid id PK
        uuid merchant_id FK
        text slug UK
        text kind "link or static_qr"
    }
    payment_buttons {
        uuid id PK
        uuid merchant_id FK
        text allowed_origins
    }
    api_idempotency {
        uuid merchant_id FK
        key_mode mode
        text route
        text key "Idempotency-Key"
        text fingerprint "same key, different body = 409"
        jsonb response
    }
    merchant_events {
        uuid id PK
        uuid merchant_id FK
        text type "payment.succeeded, dispute.opened"
        jsonb data
    }
    webhook_endpoints {
        uuid id PK
        uuid merchant_id FK
        text url "unique per business and mode"
        text secret_ciphertext "AES-256-GCM"
        webhook_endpoint_status status
    }
    webhook_deliveries {
        uuid id PK
        uuid endpoint_id FK
        uuid event_id FK "one per endpoint and event"
        webhook_delivery_status status
        integer attempts "dead after 8"
        uuid replay_of FK
    }
    webhook_attempts {
        uuid id PK
        uuid delivery_id FK
        integer attempt
        integer status_code
    }
```

## 3. Invoices and subscriptions

```mermaid
erDiagram
    merchants ||--o{ invoice_sequences : "numbers"
    merchants ||--o{ invoice_templates : "keeps"
    merchants ||--o{ invoices : "sends"
    customers ||--o{ invoices : "billed"
    invoice_templates |o--o{ invoices : "started from"
    invoices ||--o{ invoice_items : "lists"
    invoices ||--o{ invoice_payments : "paid by"
    payments |o--o| invoice_payments : "is"
    invoices ||--o{ invoice_activity : "history"
    merchants ||--o{ plans : "offers"
    customers ||--o{ subscriptions : "subscribes"
    plans ||--o{ subscriptions : "priced by"
    payment_mandates |o--o{ subscriptions : "charged on"
    subscriptions ||--o{ subscription_cycles : "bills"
    plans ||--o{ subscription_cycles : "at the price of"
    subscription_cycles |o--o| payments : "paid by"
    subscriptions ||--o{ subscription_activity : "history"

    invoice_sequences {
        uuid merchant_id FK
        key_mode mode
        integer last_number
    }
    invoice_templates {
        uuid id PK
        uuid merchant_id FK
        text name "unique per business"
    }
    invoices {
        uuid id PK
        uuid customer_id FK
        uuid template_id FK
        text number "unique per business and mode"
        invoice_status status
        numeric total_minor
        numeric amount_paid_minor
        text public_token UK "the hosted page"
        timestamp due_at
    }
    invoice_items {
        uuid id PK
        uuid invoice_id FK
        numeric quantity_milli "exact fractional quantity"
        integer tax_rate_bps
    }
    invoice_payments {
        uuid id PK
        uuid invoice_id FK
        uuid payment_id FK, UK
        invoice_payment_kind kind "finfusion or manual"
        numeric amount_minor
    }
    invoice_activity {
        uuid id PK
        uuid invoice_id FK
        text type
    }
    plans {
        uuid id PK
        uuid merchant_id FK
        numeric amount_minor
        plan_interval interval
        integer trial_days
    }
    subscriptions {
        uuid id PK
        uuid customer_id FK
        uuid plan_id FK
        uuid pending_plan_id FK "a change at period end"
        uuid mandate_id FK
        subscription_status status
        text public_token UK
        timestamp current_period_end
        timestamp next_billing_at
    }
    subscription_cycles {
        uuid id PK
        uuid subscription_id FK "one open cycle at a time"
        uuid plan_id FK
        uuid payment_id FK
        subscription_cycle_status status
        integer attempts "dunning"
        numeric due_minor
    }
    subscription_activity {
        uuid id PK
        bigint seq
        uuid subscription_id FK
        text type
    }
```

## 4. Settlement, debts, withdrawals and disputes

```mermaid
erDiagram
    merchants ||--o{ settlements : "settled in"
    settlements ||--o{ payments : "settles"
    merchants ||--o{ merchant_debts : "owes"
    settlements ||--o{ debt_recoveries : "repays"
    merchant_debts ||--o{ debt_recoveries : "repaid by"
    merchants ||--o{ withdrawals : "withdraws"
    merchants ||--o{ disputes : "answers"
    payments ||--o{ disputes : "disputed by"
    disputes ||--o{ dispute_items : "thread"

    settlements {
        uuid id PK
        uuid merchant_id FK
        text asset
        numeric run_day "one scheduled run per business, currency, day"
        settlement_status status
        numeric gross_minor
        numeric fees_minor
        numeric net_minor
        uuid entry_id "ledger entry (S23)"
    }
    merchant_debts {
        uuid id PK
        uuid merchant_id FK
        text kind "dispute_loss or dispute_fee"
        uuid source_id "unique with kind"
        numeric amount_minor
        numeric recovered_minor
    }
    debt_recoveries {
        uuid settlement_id FK
        uuid debt_id FK
        numeric amount_minor
    }
    withdrawals {
        uuid id PK
        uuid merchant_id FK
        uuid owner_user_id "paid to the owner's wallet"
        withdrawal_status status
        numeric amount_minor
        uuid entry_id "ledger entry (S29)"
    }
    disputes {
        uuid id PK
        uuid merchant_id FK
        uuid payment_id FK "one active dispute per payment"
        uuid chargeback_id UK "card-issuing chargeback"
        dispute_state state
        numeric amount_minor
        numeric frozen_reserve_minor
        numeric frozen_pending_minor
        numeric frozen_settled_minor
        numeric dispute_fee_minor "15.00 on a loss"
        timestamp evidence_due_at
        uuid freeze_entry_id "S26"
        uuid release_entry_id "S27"
        uuid loss_entry_id "S28"
    }
    dispute_items {
        uuid id PK
        bigint seq
        uuid dispute_id FK
        text party "customer, merchant, platform, system"
        text kind "message, file, state"
        text file_key "object storage"
    }
```

---

The posting schemes the `entry_id` columns name are in
`docs/posting-schemes.md` §3f; the flows that write these rows are in
`docs/sequence-diagrams-m06.md`.
