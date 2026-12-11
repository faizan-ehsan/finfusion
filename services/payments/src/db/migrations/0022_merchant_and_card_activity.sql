-- M06 — merchant payments and card purchases, in the customer's limits and feed.
--
-- ## merchant_payments: a wallet payment to a FinFusion merchant
--
-- The merchant service owns the payment (its buckets, fee, refunds) and posts
-- S21. This table is the *customer's* side of the same movement, keyed by the
-- same id, for the two things only this service does:
--
--   1. **Tier limits (ADR-010).** Money leaving a wallet counts against the
--      daily, monthly and per-payment limits and the velocity check, whoever
--      receives it. `outbound_usd` is the single source those checks read, so a
--      merchant payment belongs in it — otherwise paying a shop would be a way
--      around every limit on the account.
--   2. **The activity feed.** "Chai & Co −25.00" in the customer's history.
--
-- A card payment to a merchant is *not* here: it reaches the feed as a card
-- capture (card_activity, below), and card spending has its own per-card limits.
-- Listing it twice would show one purchase as two.
--
-- ## card_activity: card money movements, projected from card-issuing's events
--
-- The Phase 5 audit's open gap: the feed is a projection over this schema, and
-- payments cannot read `cards`. card-issuing's relay now sends each capture,
-- refund and chargeback here. Keyed by the event id, so the relay's
-- at-least-once delivery cannot list a purchase twice.

DO $$ BEGIN
  CREATE TYPE merchant_payment_status AS ENUM ('pending', 'completed', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS merchant_payments (
  -- The merchant service's payment id: one movement, one id, on both sides.
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL,
  merchant_id      uuid NOT NULL,
  merchant_name    text NOT NULL,
  -- For `outbound_usd`: "have they paid this counterparty before?"
  counterparty_id  uuid NOT NULL,
  source           text NOT NULL,
  description      text,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  usd_minor        numeric(38,0) NOT NULL DEFAULT 0 CHECK (usd_minor >= 0),
  status           merchant_payment_status NOT NULL DEFAULT 'pending',
  entry_id         uuid,
  failure_reason   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT merchant_payments_counterparty CHECK (counterparty_id = merchant_id),
  CONSTRAINT merchant_payments_source CHECK (source IN ('checkout','api','link','button','pos','invoice','subscription')),
  -- Completed means the ledger moved; failed means it did not and says why.
  CONSTRAINT merchant_payments_completed CHECK ((status = 'completed') = (entry_id IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT merchant_payments_failed CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS merchant_payments_user_idx ON merchant_payments (user_id, created_at DESC);

-- Refunds reaching the customer's wallet. Money *arriving*, so not in
-- `outbound_usd`; here for the feed. One row per merchant refund id.
CREATE TABLE IF NOT EXISTS merchant_refunds (
  id               uuid PRIMARY KEY,
  payment_id       uuid NOT NULL REFERENCES merchant_payments(id),
  user_id          uuid NOT NULL,
  merchant_id      uuid NOT NULL,
  merchant_name    text NOT NULL,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  entry_id         uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS merchant_refunds_user_idx ON merchant_refunds (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS card_activity (
  -- The event envelope's id: the relay's dedupe key.
  event_id         uuid PRIMARY KEY,
  kind             text NOT NULL,
  -- captureId / refundId / chargebackId — also unique per kind, a second guard.
  ref_id           uuid NOT NULL,
  user_id          uuid NOT NULL,
  card_id          uuid NOT NULL,
  card_last4       text,
  merchant_name    text,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  entry_id         uuid,
  occurred_at      timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT card_activity_kind CHECK (kind IN ('capture', 'refund', 'chargeback')),
  CONSTRAINT card_activity_last4 CHECK (card_last4 IS NULL OR card_last4 ~ '^[0-9]{4}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS card_activity_ref_uq ON card_activity (kind, ref_id);
CREATE INDEX IF NOT EXISTS card_activity_user_idx ON card_activity (user_id, occurred_at DESC);

-- The single source for outbound limits (ADR-010), now with merchant payments.
-- Pending counts: a payment in flight has already left the customer's control,
-- and not counting it would let two simultaneous checkouts both pass a limit
-- that only one fits under.
CREATE OR REPLACE VIEW outbound_usd AS
  SELECT 'payment'::text AS source, p.id, p.from_user_id AS user_id,
         p.to_user_id AS counterparty_id, p.usd_minor, p.created_at
  FROM payments p WHERE p.status IN ('pending', 'settled')

  UNION ALL
  SELECT 'transfer'::text, t.id, t.user_id, t.counterparty_id, t.usd_minor, t.created_at
  FROM transfers t WHERE t.status IN ('initiated', 'processing', 'settled')

  UNION ALL
  SELECT 'bill'::text, b.id, b.user_id, b.counterparty_id, b.usd_minor, b.created_at
  FROM bills b WHERE b.status = 'paid'

  UNION ALL
  SELECT 'topup'::text, tu.id, tu.user_id, tu.counterparty_id, tu.usd_minor, tu.created_at
  FROM topups tu WHERE tu.status IN ('pending', 'completed')

  UNION ALL
  SELECT 'donation'::text, d.id, d.user_id, d.counterparty_id, d.usd_minor, d.created_at
  FROM donations d WHERE d.status IN ('pending', 'completed')

  UNION ALL
  SELECT 'voucher'::text, v.id, v.buyer_user_id, NULL::uuid, v.usd_minor, v.created_at
  FROM vouchers v WHERE v.status IN ('issued', 'redeemed')

  UNION ALL
  SELECT 'remittance'::text, r.id, r.user_id, r.counterparty_id, r.usd_minor, r.created_at
  FROM remittances r
  WHERE r.status IN ('funded', 'compliance_hold', 'processing', 'delivered')

  UNION ALL
  SELECT 'merchant'::text, mp.id, mp.user_id, mp.counterparty_id, mp.usd_minor, mp.created_at
  FROM merchant_payments mp WHERE mp.status IN ('pending', 'completed');
