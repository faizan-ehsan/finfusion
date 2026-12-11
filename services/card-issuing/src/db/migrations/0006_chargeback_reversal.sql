-- P6.8 — who started a chargeback, and its reversal (S30).
--
-- A chargeback reaches this service two ways now. A **cardholder** disputes a
-- purchase at the issuer (the network simulator's `/network/chargeback`): S20
-- returns the money at once, and if the purchase was at a FinFusion merchant the
-- merchant service opens a dispute behind it. Or an **acquirer** — the merchant
-- service — returns a dispute the merchant lost through the network (S28's card
-- leg). Only the first can be reversed: when the merchant wins the dispute behind
-- it, S30 takes the money back from the cardholder, and whatever they have since
-- spent falls to the issuer's losses rather than taking them negative.

ALTER TABLE cards.chargebacks ADD COLUMN IF NOT EXISTS initiated_by text NOT NULL DEFAULT 'cardholder';
ALTER TABLE cards.chargebacks ADD COLUMN IF NOT EXISTS reversed_at timestamptz;
ALTER TABLE cards.chargebacks ADD COLUMN IF NOT EXISTS reversal_entry_id uuid;
ALTER TABLE cards.chargebacks ADD COLUMN IF NOT EXISTS reversal_collected_minor numeric(38,0);
ALTER TABLE cards.chargebacks ADD COLUMN IF NOT EXISTS reversal_uncollected_minor numeric(38,0);

DO $$ BEGIN
  ALTER TABLE cards.chargebacks ADD CONSTRAINT chargebacks_initiated_by CHECK (initiated_by IN ('cardholder', 'acquirer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  -- Reversed means posted: a reversal row with no entry claims money moved.
  ALTER TABLE cards.chargebacks ADD CONSTRAINT chargebacks_reversal CHECK (
    (reversed_at IS NULL) = (reversal_entry_id IS NULL)
    AND (reversed_at IS NULL OR (
      reversal_collected_minor >= 0 AND reversal_uncollected_minor >= 0
      AND reversal_collected_minor + reversal_uncollected_minor = amount_minor
    ))
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  -- Only a cardholder's chargeback is reversed; the acquirer's is the merchant's loss, final.
  ALTER TABLE cards.chargebacks ADD CONSTRAINT chargebacks_reversal_cardholder CHECK (reversed_at IS NULL OR initiated_by = 'cardholder');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
