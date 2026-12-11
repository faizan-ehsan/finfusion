-- M06 — FinFusion becomes an acquirer as well as an issuer (ADR-013 §2, ADR-015).
--
-- A FinFusion merchant is a merchant on the simulated card network, id
-- `ffm-<merchant uuid>`, registered by the merchant service. The network then
-- has to answer two questions it could not before:
--
--   1. *Which* merchant was this authorization made at? Rows recorded the name,
--      country and MCC — enough for a statement, not enough to say who may
--      capture it. `merchant_id` is that answer.
--   2. Who started it? A cardholder at a checkout, or a merchant charging a card
--      the cardholder saved with them (a subscription). The second is exempt
--      from 3-D Secure, as merchant-initiated transactions are in the real
--      schemes, and is never exempt from the card's controls.

ALTER TABLE cards.sim_merchants
  ADD COLUMN IF NOT EXISTS acquirer_merchant_id uuid;

-- A FinFusion merchant's network id is derived from its uuid, and only a
-- FinFusion merchant has one — so the curated demo directory and the real
-- merchants can never be confused.
DO $$ BEGIN
  ALTER TABLE cards.sim_merchants
    ADD CONSTRAINT sim_merchants_acquirer_shape CHECK (
      (acquirer_merchant_id IS NULL AND id NOT LIKE 'ffm-%') OR
      (acquirer_merchant_id IS NOT NULL AND id = 'ffm-' || acquirer_merchant_id::text)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE cards.authorizations
  ADD COLUMN IF NOT EXISTS merchant_id  text,
  ADD COLUMN IF NOT EXISTS initiated_by text NOT NULL DEFAULT 'cardholder';

DO $$ BEGIN
  ALTER TABLE cards.authorizations
    ADD CONSTRAINT authorizations_initiated_by CHECK (initiated_by IN ('cardholder', 'merchant'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A merchant-initiated charge never waits on the cardholder: no challenge.
DO $$ BEGIN
  ALTER TABLE cards.authorizations
    ADD CONSTRAINT authorizations_mit_no_challenge CHECK (initiated_by = 'cardholder' OR status <> 'pending_3ds');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- "Everything captured at this merchant" — the acquirer's reads.
CREATE INDEX IF NOT EXISTS authorizations_merchant_idx ON cards.authorizations (merchant_id, created_at DESC)
  WHERE merchant_id IS NOT NULL;
