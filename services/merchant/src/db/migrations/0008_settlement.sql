-- P6.7 — settlement: T+2 runs, the rolling reserve's release, debts recovered
-- before anything is paid out, and withdrawals to the owner's wallet.
--
-- ## Every figure traceable to an entry
--
-- A settlement run is one merchant × mode × asset × day. It records what the
-- `settlement.completed` contract states, and the CHECKs below hold it to the
-- same two equations the contract checks:
--
--   gross − fees − reserve_held − adjustments = settled            (S23's amount)
--   settled − recovered_losses − recovered_fees + reserve_released = net
--
-- `adjustments` is what refunds and dispute freezes had already drawn from these
-- payments' pending before they settled (ADR-014 §5). Each payment records what
-- it settled and which run settled it, and what of its reserve was released and
-- by which run — so a statement line can always be traced to the payments
-- behind it, and the payments to the entries that moved them.
--
-- ## One scheduled run per day
--
-- The sandbox day is the unit (ADR-014 §6). A run is scheduled at most once per
-- merchant × mode × asset × day — the partial unique index makes a second one
-- impossible, not merely unlikely — and takes every payment past its T+2 and
-- every reserve past its 90 days. A test-mode run can be triggered on demand,
-- and is marked as such.

DO $$ BEGIN CREATE TYPE merchant.settlement_status AS ENUM ('pending','completed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.withdrawal_status AS ENUM ('processing','succeeded','failed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS merchant.settlements (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id             uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                    merchant.key_mode NOT NULL,
  asset                   text NOT NULL,
  -- floor(epoch ms / day ms): which (sandbox) day this run belongs to.
  run_day                 bigint NOT NULL,
  trigger                 text NOT NULL DEFAULT 'schedule',
  status                  merchant.settlement_status NOT NULL DEFAULT 'pending',
  payment_count           integer NOT NULL DEFAULT 0,
  release_count           integer NOT NULL DEFAULT 0,
  gross_minor             bigint NOT NULL DEFAULT 0,
  fees_minor              bigint NOT NULL DEFAULT 0,
  reserve_held_minor      bigint NOT NULL DEFAULT 0,
  adjustments_minor       bigint NOT NULL DEFAULT 0,
  settled_minor           bigint NOT NULL DEFAULT 0,
  recovered_losses_minor  bigint NOT NULL DEFAULT 0,
  recovered_fees_minor    bigint NOT NULL DEFAULT 0,
  reserve_released_minor  bigint NOT NULL DEFAULT 0,
  net_minor               bigint NOT NULL DEFAULT 0,
  -- S23's entry; null when nothing was left to settle (a fully refunded day).
  entry_id                uuid,
  day_seconds             integer NOT NULL,
  attempts                integer NOT NULL DEFAULT 0,
  next_attempt_at         timestamptz,
  last_error              text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  completed_at            timestamptz,

  CONSTRAINT settlement_trigger   CHECK (trigger IN ('schedule', 'test') AND (trigger = 'schedule' OR mode = 'test')),
  CONSTRAINT settlement_amounts   CHECK (
    gross_minor >= 0 AND fees_minor >= 0 AND reserve_held_minor >= 0 AND adjustments_minor >= 0 AND settled_minor >= 0
    AND recovered_losses_minor >= 0 AND recovered_fees_minor >= 0 AND reserve_released_minor >= 0 AND net_minor >= 0
  ),
  CONSTRAINT settlement_settled   CHECK (gross_minor - fees_minor - reserve_held_minor - adjustments_minor = settled_minor),
  CONSTRAINT settlement_net       CHECK (settled_minor - recovered_losses_minor - recovered_fees_minor + reserve_released_minor = net_minor),
  CONSTRAINT settlement_recovery  CHECK (recovered_losses_minor + recovered_fees_minor <= settled_minor),
  CONSTRAINT settlement_completed CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  -- Live money that was settled was posted; test mode posts nothing (ADR-014 §7).
  CONSTRAINT settlement_entry     CHECK (status <> 'completed' OR mode = 'test' OR settled_minor = 0 OR entry_id IS NOT NULL),
  CONSTRAINT settlement_counts    CHECK (payment_count >= 0 AND release_count >= 0 AND attempts >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS settlements_day_uq ON merchant.settlements (merchant_id, mode, asset, run_day) WHERE trigger = 'schedule';
CREATE INDEX IF NOT EXISTS settlements_merchant_idx ON merchant.settlements (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS settlements_pending_idx ON merchant.settlements (next_attempt_at) WHERE status = 'pending';

-- --- What each payment settled, and where its reserve went ---------------------------------
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS settlement_id uuid REFERENCES merchant.settlements(id);
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS settled_minor bigint;
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS reserve_release_id uuid REFERENCES merchant.settlements(id);
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS reserve_released_minor bigint;
CREATE INDEX IF NOT EXISTS payments_settle_due_idx ON merchant.payments (merchant_id, mode, asset, settle_after)
  WHERE status = 'succeeded' AND settled_at IS NULL;
CREATE INDEX IF NOT EXISTS payments_release_due_idx ON merchant.payments (merchant_id, mode, asset, reserve_release_after)
  WHERE status = 'succeeded' AND reserve_released_at IS NULL;
CREATE INDEX IF NOT EXISTS payments_settlement_idx ON merchant.payments (settlement_id) WHERE settlement_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_release_idx ON merchant.payments (reserve_release_id) WHERE reserve_release_id IS NOT NULL;

-- --- Debts --------------------------------------------------------------------------------
--
-- What a merchant owes the platform: a lost dispute's shortfall the platform paid
-- the customer from losses, or a dispute fee their balance could not cover
-- (S28, ADR-014 §4). Never a negative balance — an explicit row, recovered by the
-- next settlements before anything is paid out (S23), oldest first, losses
-- before fees.
CREATE TABLE IF NOT EXISTS merchant.merchant_debts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id      uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode             merchant.key_mode NOT NULL,
  asset            text NOT NULL,
  kind             text NOT NULL,
  source_id        uuid NOT NULL,
  amount_minor     bigint NOT NULL,
  recovered_minor  bigint NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  recovered_at     timestamptz,

  CONSTRAINT debt_kind      CHECK (kind IN ('dispute_loss', 'dispute_fee')),
  CONSTRAINT debt_amounts   CHECK (amount_minor > 0 AND recovered_minor >= 0 AND recovered_minor <= amount_minor),
  CONSTRAINT debt_recovered CHECK ((recovered_minor = amount_minor) = (recovered_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS merchant_debts_source_uq ON merchant.merchant_debts (kind, source_id);
CREATE INDEX IF NOT EXISTS merchant_debts_open_idx ON merchant.merchant_debts (merchant_id, mode, asset, created_at) WHERE recovered_at IS NULL;

-- Which run repaid how much of which debt — the statement's "recovered" line, itemised.
CREATE TABLE IF NOT EXISTS merchant.debt_recoveries (
  settlement_id  uuid NOT NULL REFERENCES merchant.settlements(id) ON DELETE CASCADE,
  debt_id        uuid NOT NULL REFERENCES merchant.merchant_debts(id) ON DELETE CASCADE,
  amount_minor   bigint NOT NULL,
  PRIMARY KEY (settlement_id, debt_id),
  CONSTRAINT recovery_amount CHECK (amount_minor > 0)
);

-- --- Withdrawals (S29) ---------------------------------------------------------------------
--
-- Settled money to the owner's own FinFusion wallet: owner only, step-up, live
-- only (a test balance is not money). Payout to a bank is then the owner's
-- ordinary wallet payout — one rail for money leaving the platform.
CREATE TABLE IF NOT EXISTS merchant.withdrawals (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode              merchant.key_mode NOT NULL,
  asset             text NOT NULL,
  amount_minor      bigint NOT NULL,
  owner_user_id     uuid NOT NULL,
  requested_by      uuid NOT NULL,
  status            merchant.withdrawal_status NOT NULL DEFAULT 'processing',
  entry_id          uuid,
  failure_code      text,
  failure_message   text,
  -- Whether payments has been told, for the owner's activity feed.
  customer_side     text NOT NULL DEFAULT 'pending',
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,

  CONSTRAINT withdrawal_live      CHECK (mode = 'live'),
  CONSTRAINT withdrawal_amount    CHECK (amount_minor > 0),
  CONSTRAINT withdrawal_succeeded CHECK ((status = 'succeeded') = (entry_id IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT withdrawal_failed    CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CONSTRAINT withdrawal_side      CHECK (customer_side IN ('pending', 'done', 'none'))
);
CREATE INDEX IF NOT EXISTS withdrawals_merchant_idx ON merchant.withdrawals (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS withdrawals_retry_idx ON merchant.withdrawals (next_attempt_at)
  WHERE status = 'processing' OR customer_side = 'pending';
