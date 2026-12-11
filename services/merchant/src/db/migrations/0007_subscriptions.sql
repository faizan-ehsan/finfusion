-- P6.6 — subscriptions: plans, the subscriptions on them, one row per billing
-- period (and per prorated plan change), a timeline, and each business's
-- dunning schedule.
--
-- ## A subscription moves no money either
--
-- Like an invoice (0006), a subscription is a promise and a schedule. Every
-- charge is an ordinary **payment** (ADR-015) on the customer's saved method —
-- a mandate — with `source = 'subscription'`, posting S21 or S22 like any
-- other. What this schema adds is *when* to charge, *how much*, and what to do
-- when a charge fails.
--
-- ## One row per period, so a failed charge has somewhere to live
--
-- `subscription_cycles` is the bill for one period (or one prorated plan
-- change). A renewal opens a cycle and charges it; a failure leaves it open and
-- schedules a retry on it; a later success closes it. At most one cycle is open
-- per subscription at a time (the partial unique index below), so "which period
-- is this retry for?" always has one answer, and a retry can never be charged
-- twice for two different periods.
--
-- ## Credit and debt from plan changes
--
-- `balance_minor` is signed: positive is the customer's credit (the unused part
-- of a plan they downgraded from), negative is a small amount owed that was too
-- little to charge on its own (below the minimum charge). The next renewal
-- applies it; the cycle row records exactly how much (`balance_applied_minor`).

DO $$ BEGIN CREATE TYPE merchant.plan_interval AS ENUM ('day','week','month','year'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.subscription_status AS ENUM ('incomplete','incomplete_expired','trialing','active','past_due','canceled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.subscription_cycle_status AS ENUM ('open','paid','failed','uncollectible','void'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --- Plans -----------------------------------------------------------------------------
--
-- The price is fixed once a subscription has used the plan (enforced in the
-- service: a new price is a new plan, as in every billing system), so a
-- subscriber is never charged an amount they did not agree to. Name,
-- description, trial and the proration rule stay editable; `active = false`
-- archives a plan — nobody new can subscribe, existing subscribers carry on.
CREATE TABLE IF NOT EXISTS merchant.plans (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id     uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode            merchant.key_mode NOT NULL,
  name            text NOT NULL,
  description     text,
  asset           text NOT NULL,
  amount_minor    bigint NOT NULL,
  interval        merchant.plan_interval NOT NULL,
  interval_count  integer NOT NULL DEFAULT 1,
  trial_days      integer NOT NULL DEFAULT 0,
  -- How a switch *into* this plan is billed: `prorate` charges (or credits) the
  -- difference for the rest of the period now; `none` switches at the next renewal.
  proration       text NOT NULL DEFAULT 'prorate',
  active          boolean NOT NULL DEFAULT true,
  metadata        jsonb NOT NULL DEFAULT '{}',
  created_by_kind text NOT NULL,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT plan_name        CHECK (char_length(name) BETWEEN 1 AND 80),
  CONSTRAINT plan_description CHECK (description IS NULL OR char_length(description) <= 500),
  CONSTRAINT plan_amount      CHECK (amount_minor > 0),
  -- At most a year per period: day 1–365, week 1–52, month 1–12, year 1.
  CONSTRAINT plan_interval    CHECK (
    (interval = 'day'   AND interval_count BETWEEN 1 AND 365) OR
    (interval = 'week'  AND interval_count BETWEEN 1 AND 52)  OR
    (interval = 'month' AND interval_count BETWEEN 1 AND 12)  OR
    (interval = 'year'  AND interval_count = 1)
  ),
  CONSTRAINT plan_trial       CHECK (trial_days BETWEEN 0 AND 365),
  CONSTRAINT plan_proration   CHECK (proration IN ('prorate', 'none')),
  CONSTRAINT plan_metadata    CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192),
  CONSTRAINT plan_creator     CHECK (created_by_kind IN ('user', 'api_key'))
);
CREATE INDEX IF NOT EXISTS plans_merchant_idx ON merchant.plans (merchant_id, mode, created_at DESC);

-- --- Dunning schedule, per business -----------------------------------------------------
--
-- Days after the first failed charge on which to try again — `{1,3,5,7}` is
-- four retries over a week. After the last one fails the subscription ends.
CREATE TABLE IF NOT EXISTS merchant.subscription_settings (
  merchant_id  uuid PRIMARY KEY REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  retry_days   integer[] NOT NULL DEFAULT '{1,3,5,7}',
  updated_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT settings_retry_days CHECK (
    cardinality(retry_days) BETWEEN 1 AND 6 AND 1 <= ALL (retry_days) AND 30 >= ALL (retry_days)
  )
);

-- --- Subscriptions -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.subscriptions (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id            uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                   merchant.key_mode NOT NULL,
  customer_id            uuid NOT NULL REFERENCES merchant.customers(id),
  -- The FinFusion account paying. Known at creation for a customer found by
  -- @tag, otherwise set by whoever completes the first payment or setup.
  user_id                uuid,
  plan_id                uuid NOT NULL REFERENCES merchant.plans(id),
  quantity               integer NOT NULL DEFAULT 1,
  -- Copied from the plan (or overridden) when the subscription is created, so
  -- editing the plan's trial later does not change what this customer was offered.
  trial_days             integer NOT NULL DEFAULT 0,
  status                 merchant.subscription_status NOT NULL DEFAULT 'incomplete',
  public_token           text NOT NULL,
  mandate_id             uuid REFERENCES merchant.payment_mandates(id),
  balance_minor          bigint NOT NULL DEFAULT 0,
  billing_anchor         timestamptz,
  current_period_start   timestamptz,
  current_period_end     timestamptz,
  trial_start            timestamptz,
  trial_end              timestamptz,
  trial_notice_at        timestamptz,
  trial_notified_at      timestamptz,
  cycles_paid            integer NOT NULL DEFAULT 0,
  cancel_at_period_end   boolean NOT NULL DEFAULT false,
  cancel_requested_by    text,
  cancel_reason          text,
  canceled_at            timestamptz,
  ended_at               timestamptz,
  ended_reason           text,
  pending_plan_id        uuid REFERENCES merchant.plans(id),
  pending_quantity       integer,
  -- When the billing job next has something to do: a renewal, the end of a
  -- trial, a retry, the end of a period with a cancellation scheduled — or,
  -- while a charge is in flight, a short lease so a crash mid-charge is found.
  next_billing_at        timestamptz,
  incomplete_expires_at  timestamptz,
  past_due_since         timestamptz,
  description            text,
  metadata               jsonb NOT NULL DEFAULT '{}',
  created_by_kind        text NOT NULL,
  created_by             uuid,
  started_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sub_quantity        CHECK (quantity BETWEEN 1 AND 1000),
  CONSTRAINT sub_trial_days      CHECK (trial_days BETWEEN 0 AND 365),
  CONSTRAINT sub_token_fmt       CHECK (public_token ~ '^[A-Za-z0-9]{24}$'),
  CONSTRAINT sub_cycles          CHECK (cycles_paid >= 0),
  -- Running means it can be billed: a method, a period, and a next time to look.
  CONSTRAINT sub_running_fields  CHECK (
    status NOT IN ('trialing', 'active', 'past_due')
    OR (mandate_id IS NOT NULL AND current_period_start IS NOT NULL AND current_period_end IS NOT NULL AND next_billing_at IS NOT NULL)
  ),
  CONSTRAINT sub_trial_fields    CHECK (status <> 'trialing' OR (trial_start IS NOT NULL AND trial_end IS NOT NULL)),
  CONSTRAINT sub_past_due        CHECK ((status = 'past_due') = (past_due_since IS NOT NULL)),
  CONSTRAINT sub_ended           CHECK ((status IN ('canceled', 'incomplete_expired')) = (ended_at IS NOT NULL)),
  CONSTRAINT sub_incomplete      CHECK (status <> 'incomplete' OR incomplete_expires_at IS NOT NULL),
  -- A live subscription that has started is paid by a FinFusion account.
  CONSTRAINT sub_live_user       CHECK (mode = 'test' OR status IN ('incomplete', 'incomplete_expired') OR user_id IS NOT NULL),
  CONSTRAINT sub_pending         CHECK ((pending_plan_id IS NULL) = (pending_quantity IS NULL) AND (pending_quantity IS NULL OR pending_quantity BETWEEN 1 AND 1000)),
  CONSTRAINT sub_cancel_by       CHECK (cancel_requested_by IS NULL OR cancel_requested_by IN ('customer', 'merchant')),
  CONSTRAINT sub_cancel_reason   CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 300),
  CONSTRAINT sub_ended_reason    CHECK (ended_reason IS NULL OR ended_reason IN ('customer', 'merchant', 'dunning', 'incomplete_expired')),
  CONSTRAINT sub_description     CHECK (description IS NULL OR char_length(description) <= 200),
  CONSTRAINT sub_metadata        CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192),
  CONSTRAINT sub_creator         CHECK (created_by_kind IN ('user', 'api_key'))
);
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_token_uq ON merchant.subscriptions (public_token);
CREATE INDEX IF NOT EXISTS subscriptions_merchant_idx ON merchant.subscriptions (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS subscriptions_customer_idx ON merchant.subscriptions (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS subscriptions_user_idx     ON merchant.subscriptions (user_id, created_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS subscriptions_plan_idx     ON merchant.subscriptions (plan_id);
-- What the billing job walks — each partial, so it reads only rows with work to do.
CREATE INDEX IF NOT EXISTS subscriptions_billing_idx  ON merchant.subscriptions (next_billing_at) WHERE status IN ('trialing', 'active', 'past_due');
CREATE INDEX IF NOT EXISTS subscriptions_trial_idx    ON merchant.subscriptions (trial_notice_at) WHERE status = 'trialing' AND trial_notified_at IS NULL;
CREATE INDEX IF NOT EXISTS subscriptions_expiry_idx   ON merchant.subscriptions (incomplete_expires_at) WHERE status = 'incomplete';

-- --- Billing periods ------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.subscription_cycles (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id        uuid NOT NULL REFERENCES merchant.subscriptions(id) ON DELETE CASCADE,
  merchant_id            uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                   merchant.key_mode NOT NULL,
  -- `cycle`: one period of the plan. `proration`: the difference charged now
  -- for switching plans part-way through one.
  kind                   text NOT NULL,
  number                 integer,
  plan_id                uuid NOT NULL REFERENCES merchant.plans(id),
  quantity               integer NOT NULL,
  -- A proration that starts a new period (an interval change) carries it here
  -- and the subscription takes it on success.
  resets_period          boolean NOT NULL DEFAULT false,
  asset                  text NOT NULL,
  period_start           timestamptz NOT NULL,
  period_end             timestamptz NOT NULL,
  amount_minor           bigint NOT NULL,
  balance_applied_minor  bigint NOT NULL DEFAULT 0,
  due_minor              bigint NOT NULL,
  status                 merchant.subscription_cycle_status NOT NULL DEFAULT 'open',
  attempts               integer NOT NULL DEFAULT 0,
  first_failed_at        timestamptz,
  next_retry_at          timestamptz,
  last_failure_code      text,
  last_failure_message   text,
  payment_id             uuid REFERENCES merchant.payments(id),
  last_payment_id        uuid REFERENCES merchant.payments(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  paid_at                timestamptz,
  closed_at              timestamptz,

  CONSTRAINT cycle_kind     CHECK (kind IN ('cycle', 'proration')),
  CONSTRAINT cycle_number   CHECK ((kind = 'cycle') = (number IS NOT NULL) AND (number IS NULL OR number >= 1)),
  CONSTRAINT cycle_quantity CHECK (quantity BETWEEN 1 AND 1000),
  CONSTRAINT cycle_period   CHECK (period_end > period_start),
  CONSTRAINT cycle_amounts  CHECK (amount_minor >= 0 AND due_minor >= 0 AND due_minor = amount_minor - balance_applied_minor),
  CONSTRAINT cycle_paid     CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CONSTRAINT cycle_closed   CHECK ((status = 'open') = (closed_at IS NULL)),
  -- A paid cycle with something due was paid by a payment; one fully covered by credit was not.
  CONSTRAINT cycle_paid_by  CHECK (status <> 'paid' OR due_minor = 0 OR payment_id IS NOT NULL),
  CONSTRAINT cycle_attempts CHECK (attempts >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS subscription_cycles_number_uq ON merchant.subscription_cycles (subscription_id, number) WHERE kind = 'cycle';
-- One bill being chased at a time.
CREATE UNIQUE INDEX IF NOT EXISTS subscription_cycles_open_uq   ON merchant.subscription_cycles (subscription_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS subscription_cycles_sub_idx          ON merchant.subscription_cycles (subscription_id, created_at DESC);

-- --- Timeline -----------------------------------------------------------------------------------
--
-- Ordered by `seq`, not by `created_at`: two entries written in one
-- transaction ("charged", then "payment method updated") share `now()`, and a
-- timeline that shows them in either order depending on the heap is wrong half
-- the time. An identity column is the order they were written in.
CREATE TABLE IF NOT EXISTS merchant.subscription_activity (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              bigint GENERATED ALWAYS AS IDENTITY,
  subscription_id  uuid NOT NULL REFERENCES merchant.subscriptions(id) ON DELETE CASCADE,
  type             text NOT NULL,
  detail           jsonb NOT NULL DEFAULT '{}',
  actor_kind       text NOT NULL,
  actor_id         uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sub_activity_type  CHECK (type ~ '^[a-z_]+$'),
  CONSTRAINT sub_activity_actor CHECK (actor_kind IN ('user', 'api_key', 'customer', 'system'))
);
CREATE INDEX IF NOT EXISTS subscription_activity_idx ON merchant.subscription_activity (subscription_id, seq);

-- --- A payment knows which subscription period it paid -------------------------------------------
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS subscription_id uuid REFERENCES merchant.subscriptions(id);
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS subscription_cycle_id uuid REFERENCES merchant.subscription_cycles(id);
CREATE INDEX IF NOT EXISTS payments_subscription_idx ON merchant.payments (subscription_id, created_at DESC) WHERE subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_cycle_idx        ON merchant.payments (subscription_cycle_id) WHERE subscription_cycle_id IS NOT NULL;

-- --- A mandate granted without a payment ------------------------------------------------------------
--
-- A free trial needs the customer's permission to charge them later, and there
-- is nothing to charge today. The customer grants it themselves, signed in and
-- under a fresh step-up — FinFusion's strong authentication, the same consent a
-- saved wallet already needs at a checkout — and a card is verified on the
-- network (a zero-amount account check: frozen, expired or blocked online is
-- refused) before its token is kept. `created_via` says which way it came.
ALTER TABLE merchant.payment_mandates ALTER COLUMN created_from_payment_id DROP NOT NULL;
ALTER TABLE merchant.payment_mandates ADD COLUMN IF NOT EXISTS created_via text NOT NULL DEFAULT 'payment';
DO $$ BEGIN
  ALTER TABLE merchant.payment_mandates ADD CONSTRAINT mandates_created_via
    CHECK (created_via IN ('payment', 'setup') AND (created_via = 'payment') = (created_from_payment_id IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
