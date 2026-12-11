-- M05 — card issuing.
--
-- The constraints in this file are the point of it. Every one of them encodes a
-- rule that would otherwise live only in a service method, and M04 spent a day
-- proving what happens when bookkeeping is trusted to code alone: a counter
-- drifted from the rows it described, and only a CHECK noticed.

CREATE SCHEMA IF NOT EXISTS cards;

-- --- Enums -------------------------------------------------------------------

DO $$ BEGIN CREATE TYPE cards.card_type AS ENUM ('virtual','disposable','physical'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.card_status AS ENUM ('active','frozen','closed','expired'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.card_scheme AS ENUM ('visa','mastercard'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.auth_channel AS ENUM ('online','pos','atm','contactless'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.auth_status AS ENUM ('pending_3ds','approved','declined','captured','partially_captured','voided','expired','reversed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.physical_order_status AS ENUM ('ordered','printed','shipped','delivered','cancelled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.three_ds_status AS ENUM ('issued','verified','failed','expired'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.limit_window AS ENUM ('daily','monthly'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --- Cards -------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.cards (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid NOT NULL,
  type                    cards.card_type NOT NULL,
  scheme                  cards.card_scheme NOT NULL,
  status                  cards.card_status NOT NULL DEFAULT 'active',
  asset                   text NOT NULL,
  last4                   text NOT NULL,
  exp_month               integer NOT NULL,
  exp_year                integer NOT NULL,
  network_token           text NOT NULL,
  art_key                 text NOT NULL DEFAULT 'graphite',
  label                   text,
  merchant_lock           text,
  single_use_consumed_at  timestamptz,
  frozen_at               timestamptz,
  closed_at               timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT cards_last4_shape CHECK (last4 ~ '^[0-9]{4}$'),
  CONSTRAINT cards_exp_month_range CHECK (exp_month BETWEEN 1 AND 12),
  CONSTRAINT cards_exp_year_range CHECK (exp_year BETWEEN 2020 AND 2100),

  -- A frozen card carries the moment it was frozen, and an unfrozen one does
  -- not. Without this the two can disagree, and the card detail screen shows
  -- "frozen since —".
  CONSTRAINT cards_frozen_has_timestamp CHECK (
    (status = 'frozen') = (frozen_at IS NOT NULL)
  ),
  CONSTRAINT cards_closed_has_timestamp CHECK (
    (status = 'closed') = (closed_at IS NOT NULL)
  ),

  -- Only a disposable card can be consumed. A reusable card with a consumption
  -- timestamp would be silently dead, and nothing in the UI would explain why.
  CONSTRAINT cards_single_use_is_disposable CHECK (
    single_use_consumed_at IS NULL OR type = 'disposable'
  )
);

CREATE INDEX IF NOT EXISTS cards_user_idx ON cards.cards (user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS cards_token_uq ON cards.cards (network_token);

-- --- Vault -------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.card_vault (
  card_id     uuid PRIMARY KEY REFERENCES cards.cards(id) ON DELETE CASCADE,
  enc_pan     text NOT NULL,
  pan_iv      text NOT NULL,
  pan_tag     text NOT NULL,
  enc_cvv     text NOT NULL,
  cvv_iv      text NOT NULL,
  cvv_tag     text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),

  -- The ciphertext columns must never hold something that looks like a PAN.
  -- This is a cheap tripwire for the failure that matters most here: a code path
  -- that writes plaintext because encryption silently returned its input.
  CONSTRAINT vault_pan_not_plaintext CHECK (enc_pan !~ '^[0-9]{12,19}$'),
  CONSTRAINT vault_cvv_not_plaintext CHECK (enc_cvv !~ '^[0-9]{3,4}$'),
  CONSTRAINT vault_iv_present CHECK (length(pan_iv) > 0 AND length(cvv_iv) > 0),
  CONSTRAINT vault_tag_present CHECK (length(pan_tag) > 0 AND length(cvv_tag) > 0)
);

CREATE TABLE IF NOT EXISTS cards.card_pins (
  card_id    uuid PRIMARY KEY REFERENCES cards.cards(id) ON DELETE CASCADE,
  hash       text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- scrypt output, never a four-digit string.
  CONSTRAINT pin_not_plaintext CHECK (hash !~ '^[0-9]{4,12}$')
);

-- --- Controls and limits -----------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.card_controls (
  card_id       uuid PRIMARY KEY REFERENCES cards.cards(id) ON DELETE CASCADE,
  online        boolean NOT NULL DEFAULT true,
  pos           boolean NOT NULL DEFAULT true,
  atm           boolean NOT NULL DEFAULT false,
  contactless   boolean NOT NULL DEFAULT true,
  international boolean NOT NULL DEFAULT false,
  blocked_mccs  jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT controls_blocked_mccs_is_array CHECK (jsonb_typeof(blocked_mccs) = 'array')
);

-- `period`, not `window`. `WINDOW` is a reserved word in Postgres (the SQL:2003
-- window-function clause), so `window cards.limit_window NOT NULL` fails to
-- parse with an error that points at the column and says only "syntax error at
-- or near". The domain word is still "window" everywhere a human reads it — the
-- Drizzle model maps its `window` property onto this column — because renaming
-- the concept to satisfy the parser would be letting the database name the
-- domain.
CREATE TABLE IF NOT EXISTS cards.card_limits (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id      uuid NOT NULL REFERENCES cards.cards(id) ON DELETE CASCADE,
  period       cards.limit_window NOT NULL,
  mcc          text,
  amount_minor numeric(38,0) NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT card_limits_positive CHECK (amount_minor > 0),
  CONSTRAINT card_limits_mcc_shape CHECK (mcc IS NULL OR mcc ~ '^[0-9]{4}$')
);

CREATE INDEX IF NOT EXISTS card_limits_card_idx ON cards.card_limits (card_id);

-- One limit per (card, period, mcc). A unique index over a nullable column will
-- not do it: NULLs never collide, so a card could hold five different "all
-- spend" daily limits and the engine would pick whichever it read first.
CREATE UNIQUE INDEX IF NOT EXISTS card_limits_unique
  ON cards.card_limits (card_id, period, COALESCE(mcc, '*'));

-- --- Authorizations ----------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.authorizations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id          uuid NOT NULL REFERENCES cards.cards(id) ON DELETE RESTRICT,
  user_id          uuid NOT NULL,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL,
  captured_minor   numeric(38,0) NOT NULL DEFAULT 0,
  merchant_name    text NOT NULL,
  merchant_country text NOT NULL,
  mcc              text NOT NULL,
  channel          cards.auth_channel NOT NULL,
  status           cards.auth_status NOT NULL,
  decline_reason   text,
  decline_code     text,
  hold_entry_id    uuid,
  release_entry_id uuid,
  expires_at       timestamptz,
  network_ref      text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT auth_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT auth_mcc_shape CHECK (mcc ~ '^[0-9]{4}$'),

  -- Captured can never exceed authorized. This is the card equivalent of
  -- `payout_counts_within_total`, and it is here for the same reason: the
  -- arithmetic is done in a service, and a service can be wrong.
  CONSTRAINT auth_captured_within_amount CHECK (
    captured_minor >= 0 AND captured_minor <= amount_minor
  ),

  -- A decline says why, and nothing else does. "Declined" with no reason is the
  -- support ticket; "approved" with a reason is a lie in the audit trail.
  CONSTRAINT auth_declined_has_reason CHECK (
    (status = 'declined') = (decline_reason IS NOT NULL AND decline_code IS NOT NULL)
  ),

  -- Money is held from the moment an authorization is approved and stays held
  -- until it is captured, voided or expired. The two states that legitimately
  -- have no hold are the two where no money ever moved.
  CONSTRAINT auth_hold_matches_status CHECK (
    (status IN ('pending_3ds','declined') AND hold_entry_id IS NULL)
    OR (status NOT IN ('pending_3ds','declined') AND hold_entry_id IS NOT NULL)
  ),

  -- An approved authorization expires; a terminal one does not need to.
  CONSTRAINT auth_live_has_expiry CHECK (
    status <> 'approved' OR expires_at IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS authorizations_card_idx ON cards.authorizations (card_id, status);
CREATE INDEX IF NOT EXISTS authorizations_user_idx ON cards.authorizations (user_id, created_at);
CREATE INDEX IF NOT EXISTS authorizations_window_idx ON cards.authorizations (card_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS authorizations_network_ref_uq ON cards.authorizations (network_ref);

-- --- Captures, refunds, chargebacks -----------------------------------------

CREATE TABLE IF NOT EXISTS cards.captures (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  authorization_id uuid NOT NULL REFERENCES cards.authorizations(id) ON DELETE RESTRICT,
  amount_minor     numeric(38,0) NOT NULL,
  entry_id         uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT capture_amount_positive CHECK (amount_minor > 0)
);
CREATE INDEX IF NOT EXISTS captures_auth_idx ON cards.captures (authorization_id);

CREATE TABLE IF NOT EXISTS cards.refunds (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capture_id   uuid NOT NULL REFERENCES cards.captures(id) ON DELETE RESTRICT,
  amount_minor numeric(38,0) NOT NULL,
  reason       text,
  entry_id     uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refund_amount_positive CHECK (amount_minor > 0)
);
CREATE INDEX IF NOT EXISTS refunds_capture_idx ON cards.refunds (capture_id);

CREATE TABLE IF NOT EXISTS cards.chargebacks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capture_id   uuid NOT NULL REFERENCES cards.captures(id) ON DELETE RESTRICT,
  amount_minor numeric(38,0) NOT NULL,
  reason_code  text NOT NULL,
  reason       text NOT NULL,
  entry_id     uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chargeback_amount_positive CHECK (amount_minor > 0)
);
CREATE INDEX IF NOT EXISTS chargebacks_capture_idx ON cards.chargebacks (capture_id);

-- The total returned against one capture can never exceed it. Refunds and
-- chargebacks are separate tables but draw on the same pot, so neither table
-- can express this alone — hence a trigger rather than a CHECK.
CREATE OR REPLACE FUNCTION cards.assert_returns_within_capture() RETURNS trigger AS $$
DECLARE
  captured numeric(38,0);
  returned numeric(38,0);
BEGIN
  SELECT amount_minor INTO captured FROM cards.captures WHERE id = NEW.capture_id;

  SELECT COALESCE((SELECT SUM(amount_minor) FROM cards.refunds WHERE capture_id = NEW.capture_id), 0)
       + COALESCE((SELECT SUM(amount_minor) FROM cards.chargebacks WHERE capture_id = NEW.capture_id), 0)
    INTO returned;

  IF returned > captured THEN
    RAISE EXCEPTION 'returns (%) exceed capture (%) for capture %', returned, captured, NEW.capture_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS refunds_within_capture ON cards.refunds;
CREATE CONSTRAINT TRIGGER refunds_within_capture
  AFTER INSERT ON cards.refunds
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION cards.assert_returns_within_capture();

DROP TRIGGER IF EXISTS chargebacks_within_capture ON cards.chargebacks;
CREATE CONSTRAINT TRIGGER chargebacks_within_capture
  AFTER INSERT ON cards.chargebacks
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION cards.assert_returns_within_capture();

-- --- 3-D Secure --------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.three_ds_challenges (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  authorization_id uuid NOT NULL REFERENCES cards.authorizations(id) ON DELETE CASCADE,
  code_hash        text NOT NULL,
  status           cards.three_ds_status NOT NULL DEFAULT 'issued',
  attempts         integer NOT NULL DEFAULT 0,
  expires_at       timestamptz NOT NULL,
  verified_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT three_ds_code_not_plaintext CHECK (code_hash !~ '^[0-9]{4,8}$'),
  CONSTRAINT three_ds_verified_has_timestamp CHECK (
    (status = 'verified') = (verified_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS three_ds_auth_idx ON cards.three_ds_challenges (authorization_id, status);

-- --- Physical orders ---------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.physical_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id         uuid NOT NULL REFERENCES cards.cards(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  status          cards.physical_order_status NOT NULL DEFAULT 'ordered',
  recipient_name  text NOT NULL,
  line1           text NOT NULL,
  line2           text,
  city            text NOT NULL,
  postcode        text NOT NULL,
  country         text NOT NULL,
  tracking_ref    text NOT NULL,
  next_advance_at timestamptz,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT order_delivered_has_timestamp CHECK (
    (status = 'delivered') = (delivered_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS physical_orders_card_idx ON cards.physical_orders (card_id);
CREATE INDEX IF NOT EXISTS physical_orders_due_idx ON cards.physical_orders (status, next_advance_at);

-- One live order per card. Re-ordering a card that is already in the post is a
-- mistake, not a feature.
CREATE UNIQUE INDEX IF NOT EXISTS physical_orders_one_live
  ON cards.physical_orders (card_id)
  WHERE status IN ('ordered','printed','shipped');

-- --- Audit -------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.card_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id    uuid NOT NULL REFERENCES cards.cards(id) ON DELETE RESTRICT,
  user_id    uuid NOT NULL,
  kind       text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor      text NOT NULL,
  trace_id   text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS card_events_card_idx ON cards.card_events (card_id, created_at);

-- Append-only, enforced. "We only ever insert" is a description of today's code,
-- not a property of the table; an audit trail that a future bug can rewrite has
-- no evidentiary value at the moment it is needed.
CREATE OR REPLACE FUNCTION cards.card_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'cards.card_events is append-only (attempted %)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS card_events_no_update ON cards.card_events;
CREATE TRIGGER card_events_no_update
  BEFORE UPDATE OR DELETE ON cards.card_events
  FOR EACH ROW EXECUTE FUNCTION cards.card_events_append_only();

-- --- Simulated merchants -----------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.sim_merchants (
  id                text PRIMARY KEY,
  name              text NOT NULL,
  mcc               text NOT NULL,
  country           text NOT NULL,
  category          text NOT NULL,
  always_declines   boolean NOT NULL DEFAULT false,
  always_challenges boolean NOT NULL DEFAULT false,
  CONSTRAINT sim_merchant_mcc_shape CHECK (mcc ~ '^[0-9]{4}$')
);

-- A spread of MCCs, countries and behaviours, so every branch of the control
-- engine and both 3DS paths can be demonstrated without editing data by hand.
INSERT INTO cards.sim_merchants (id, name, mcc, country, category, always_declines, always_challenges) VALUES
  ('mrc-daily-grocer',   'Daily Grocer',        '5411', 'PK', 'groceries',     false, false),
  ('mrc-metro-fuel',     'Metro Fuel',          '5541', 'PK', 'fuel',          false, false),
  ('mrc-cinema-one',     'Cinema One',          '7832', 'PK', 'entertainment', false, false),
  -- Streamly is domestic on purpose. It is the merchant the 3DS demo uses, and
  -- a foreign one would be refused by the `international` control — which
  -- defaults off — before 3DS was ever reached. The demo would then show a
  -- perfectly correct international block where a challenge was expected, and
  -- read as a broken 3DS flow. Found by running the acceptance walk.
  ('mrc-streamly',       'Streamly',            '5815', 'PK', 'subscriptions', false, true),
  -- Global Air is the one that needs both: international *and* a challenge.
  ('mrc-global-air',     'Global Air',          '4511', 'AE', 'travel',        false, true),
  ('mrc-london-books',   'London Books',        '5942', 'GB', 'shopping',      false, false),
  ('mrc-atm-central',    'Central ATM',         '6011', 'PK', 'cash',          false, false),
  -- Domestic for the same reason Streamly is: this merchant exists to
  -- demonstrate "the merchant's bank declined" (402), and a foreign one is
  -- refused by the international control (403) before the forced decline is
  -- ever consulted. Each demo merchant isolates the one behaviour it is for.
  ('mrc-offline-outage', 'Offline Outage Ltd',  '5999', 'PK', 'shopping',      true,  false)
ON CONFLICT (id) DO NOTHING;

-- --- Outbox ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cards.outbox (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text
);
CREATE INDEX IF NOT EXISTS cards_outbox_pending_idx ON cards.outbox (published_at, created_at);
