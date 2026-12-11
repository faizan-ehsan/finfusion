-- M07 (P7.2) — cash-in and cash-out at an agent: the customer's one-time code,
-- and the customer's feed line, on the operation's own row.
--
-- The code is stored only as a salted hash (`crypto/secrets.ts`), for five
-- minutes and five tries. `feed_recorded_at` is when payments was told — the
-- customer's activity line and, for a cash-out, the end of its pending hold on
-- their limits — so a posted operation whose telling failed is finished by the
-- job, not forgotten.

ALTER TABLE engagement.agent_transactions
  ADD COLUMN IF NOT EXISTS otp_hash          text,
  ADD COLUMN IF NOT EXISTS otp_expires_at    timestamptz,
  ADD COLUMN IF NOT EXISTS otp_attempts      integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS otp_sends         integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customer_label    text,
  ADD COLUMN IF NOT EXISTS feed_recorded_at  timestamptz;

DO $$ BEGIN
  ALTER TABLE engagement.agent_transactions
    ADD CONSTRAINT agent_tx_otp CHECK (status <> 'awaiting_otp' OR (otp_hash IS NOT NULL AND otp_expires_at IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE engagement.agent_transactions
    ADD CONSTRAINT agent_tx_otp_counts CHECK (otp_attempts >= 0 AND otp_sends >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Only a cash operation is told to payments.
DO $$ BEGIN
  ALTER TABLE engagement.agent_transactions
    ADD CONSTRAINT agent_tx_feed CHECK (feed_recorded_at IS NULL OR kind IN ('cash_in','cash_out'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS agent_tx_feed_due_idx ON engagement.agent_transactions (completed_at)
  WHERE status = 'posted' AND feed_recorded_at IS NULL AND kind IN ('cash_in','cash_out');
CREATE INDEX IF NOT EXISTS agent_tx_super_idx ON engagement.agent_transactions (super_agent_id, created_at DESC)
  WHERE super_agent_id IS NOT NULL;

-- A cash-in costs the customer nothing (ADR-019 §2); a settlement's commission
-- part is never more than the whole (S35: amount = commission + float).
DO $$ BEGIN
  ALTER TABLE engagement.agent_transactions
    ADD CONSTRAINT agent_tx_cashin_free CHECK (kind <> 'cash_in' OR fee_minor = 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE engagement.agent_transactions
    ADD CONSTRAINT agent_tx_settlement CHECK (kind <> 'settlement' OR commission_minor <= amount_minor);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
