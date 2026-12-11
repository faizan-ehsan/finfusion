-- P6.3 — acquiring: checkout sessions, payments, refunds, orders, customers,
-- saved payment methods, payment links, buttons, static QR, checkout settings,
-- the merchant event log, and server-API idempotency.
--
-- ## Money lives in the ledger; this schema records *why* it moved
--
-- Every amount here is a record of an entry the ledger holds (S21, S22, S25),
-- never a balance of its own. The one exception is deliberate and ADR-014 §5
-- names it: each payment carries what is **left** of its fee, its reserve and
-- its pending settlement, because refunds and dispute freezes draw on *that
-- payment's* remainder first. Summed over a merchant's unsettled payments,
-- `pending_remaining_minor` equals the ledger's PENDING_SETTLEMENT balance, and
-- `reserve_remaining_minor` its RESERVE; the settlement gate (P6.7) checks it.
--
-- ## Test mode is a column, not a copy
--
-- `mode` sits on every row a key can create. A test key reads and writes only
-- test rows; nothing in test mode posts to the ledger, moves a card, or tells a
-- customer anything (ADR-014 §7). The CHECKs below make "a test payment with a
-- ledger entry" and "a live payment without one" unrepresentable.

DO $$ BEGIN CREATE TYPE merchant.payment_method AS ENUM ('wallet','card'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.payment_status AS ENUM ('processing','requires_action','succeeded','failed','canceled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.session_status AS ENUM ('open','processing','requires_action','completed','expired','canceled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.refund_status AS ENUM ('processing','succeeded','failed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.fulfillment_status AS ENUM ('unfulfilled','fulfilled','canceled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.mandate_status AS ENUM ('active','revoked'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --- Customers -----------------------------------------------------------------
--
-- A merchant's record of someone who paid them. A FinFusion payer is linked by
-- user id — one customer per user per merchant per mode, so a returning
-- customer's history is one row and not one per purchase. A merchant may also
-- create customers from its own backend with its own reference.
CREATE TABLE IF NOT EXISTS merchant.customers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id     uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode            merchant.key_mode NOT NULL,
  user_id         uuid,
  email           text,
  name            text,
  phone           text,
  external_ref    text,
  metadata        jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT customers_email      CHECK (email IS NULL OR (char_length(email) <= 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  CONSTRAINT customers_name       CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 120),
  CONSTRAINT customers_phone      CHECK (phone IS NULL OR phone ~ '^\+?[0-9 ()-]{6,20}$'),
  CONSTRAINT customers_ref        CHECK (external_ref IS NULL OR char_length(external_ref) BETWEEN 1 AND 100),
  CONSTRAINT customers_metadata   CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192)
);
CREATE UNIQUE INDEX IF NOT EXISTS customers_user_uq ON merchant.customers (merchant_id, mode, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS customers_ref_uq  ON merchant.customers (merchant_id, mode, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS customers_merchant_idx   ON merchant.customers (merchant_id, mode, created_at DESC);

-- --- Saved payment methods (mandates) --------------------------------------------
--
-- The customer's permission for this merchant to charge them again without
-- them present — a subscription cycle, a top-up of an account. Granted only at
-- a checkout the customer completed themselves, and revocable by either side.
--
-- A card mandate holds the card's network token, sealed like an API secret
-- (AES-256-GCM under MERCHANT_SECRET_KEY): a network token is not a card number
-- and keeps PCI scope in the card vault (ADR-012), but it is still a credential
-- that moves money, and a database dump must not hand one over.
CREATE TABLE IF NOT EXISTS merchant.payment_mandates (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id             uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                    merchant.key_mode NOT NULL,
  customer_id             uuid NOT NULL REFERENCES merchant.customers(id),
  user_id                 uuid,
  method                  merchant.payment_method NOT NULL,
  card_token_enc          text,
  card_token_iv           text,
  card_token_tag          text,
  key_version             integer NOT NULL DEFAULT 1,
  card_last4              text,
  card_scheme             text,
  card_exp_month          integer,
  card_exp_year           integer,
  status                  merchant.mandate_status NOT NULL DEFAULT 'active',
  created_from_payment_id uuid NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  revoked_at              timestamptz,
  revoked_by              text,

  CONSTRAINT mandates_live_user   CHECK (mode = 'test' OR user_id IS NOT NULL),
  -- A live card mandate carries a sealed token; a test one never does.
  CONSTRAINT mandates_card_token  CHECK (
    (method = 'card' AND mode = 'live') = (card_token_enc IS NOT NULL AND card_token_iv IS NOT NULL AND card_token_tag IS NOT NULL)
  ),
  CONSTRAINT mandates_token_sealed CHECK (card_token_enc IS NULL OR card_token_enc NOT LIKE 'tok_%'),
  CONSTRAINT mandates_card_last4  CHECK (card_last4 IS NULL OR card_last4 ~ '^[0-9]{4}$'),
  CONSTRAINT mandates_card_fields CHECK (method = 'wallet' OR card_last4 IS NOT NULL),
  CONSTRAINT mandates_revoked     CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CONSTRAINT mandates_revoked_by  CHECK (revoked_by IS NULL OR revoked_by IN ('customer','merchant'))
);
CREATE INDEX IF NOT EXISTS mandates_customer_idx ON merchant.payment_mandates (customer_id, status);
CREATE INDEX IF NOT EXISTS mandates_user_idx     ON merchant.payment_mandates (user_id, status) WHERE user_id IS NOT NULL;

-- --- Checkout sessions ------------------------------------------------------------
--
-- One hosted-checkout attempt to collect one amount. Created by the merchant's
-- backend (API), a payment link, a pay button, the point of sale, or the portal.
-- A session can see several payment attempts — a declined card, then the
-- wallet — and completes with exactly one.
CREATE TABLE IF NOT EXISTS merchant.checkout_sessions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id           uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                  merchant.key_mode NOT NULL,
  status                merchant.session_status NOT NULL DEFAULT 'open',
  source                text NOT NULL,
  -- The link, button or invoice the session came from.
  source_ref            uuid,
  asset                 text NOT NULL,
  amount_minor          numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  description           text,
  line_items            jsonb NOT NULL DEFAULT '[]',
  order_reference       text,
  customer_id           uuid REFERENCES merchant.customers(id),
  customer_email        text,
  allowed_methods       merchant.payment_method[] NOT NULL DEFAULT '{wallet,card}',
  save_payment_method   boolean NOT NULL DEFAULT false,
  success_url           text,
  cancel_url            text,
  metadata              jsonb NOT NULL DEFAULT '{}',
  payment_id            uuid,
  last_error_code       text,
  last_error_message    text,
  created_by_kind       text NOT NULL,
  created_by_id         uuid,
  expires_at            timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  completed_at          timestamptz,
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT sessions_source      CHECK (source IN ('checkout','api','link','button','pos','invoice','subscription')),
  CONSTRAINT sessions_asset       CHECK (asset ~ '^[A-Z]{3}$'),
  CONSTRAINT sessions_description CHECK (description IS NULL OR char_length(description) <= 200),
  CONSTRAINT sessions_reference   CHECK (order_reference IS NULL OR char_length(order_reference) BETWEEN 1 AND 100),
  CONSTRAINT sessions_items       CHECK (jsonb_typeof(line_items) = 'array' AND jsonb_array_length(line_items) <= 100),
  CONSTRAINT sessions_metadata    CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192),
  CONSTRAINT sessions_methods     CHECK (cardinality(allowed_methods) >= 1),
  CONSTRAINT sessions_created_by  CHECK (created_by_kind IN ('user','api_key','public','system')),
  -- Completed means paid, by exactly the payment it names.
  CONSTRAINT sessions_completed   CHECK ((status = 'completed') = (payment_id IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT sessions_urls        CHECK (
    (success_url IS NULL OR success_url ~ '^https?://') AND (cancel_url IS NULL OR cancel_url ~ '^https?://')
  )
);
CREATE INDEX IF NOT EXISTS sessions_merchant_idx ON merchant.checkout_sessions (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx   ON merchant.checkout_sessions (expires_at) WHERE status IN ('open','requires_action');

-- --- Payments ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.payments (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id               uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                      merchant.key_mode NOT NULL,
  session_id                uuid REFERENCES merchant.checkout_sessions(id),
  customer_id               uuid REFERENCES merchant.customers(id),
  user_id                   uuid,
  mandate_id                uuid REFERENCES merchant.payment_mandates(id),
  method                    merchant.payment_method NOT NULL,
  source                    text NOT NULL,
  initiated_by              text NOT NULL DEFAULT 'customer',
  status                    merchant.payment_status NOT NULL DEFAULT 'processing',

  asset                     text NOT NULL,
  amount_minor              numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_minor                 numeric(38,0) NOT NULL DEFAULT 0,
  reserve_minor             numeric(38,0) NOT NULL DEFAULT 0,
  net_minor                 numeric(38,0) NOT NULL DEFAULT 0,
  -- ADR-014 §5: what is left of each part, drawn by refunds and freezes.
  fee_remaining_minor       numeric(38,0) NOT NULL DEFAULT 0,
  reserve_remaining_minor   numeric(38,0) NOT NULL DEFAULT 0,
  pending_remaining_minor   numeric(38,0) NOT NULL DEFAULT 0,
  refunded_minor            numeric(38,0) NOT NULL DEFAULT 0,

  description               text,
  order_reference           text,
  metadata                  jsonb NOT NULL DEFAULT '{}',

  card_authorization_id     uuid,
  card_capture_id           uuid,
  card_last4                text,
  card_scheme               text,
  three_ds                  boolean NOT NULL DEFAULT false,
  challenge_id              uuid,
  save_mandate              boolean NOT NULL DEFAULT false,
  -- The card's credential-on-file token while a "save this card" payment is
  -- still waiting on 3-D Secure: sealed like a mandate's, moved onto the
  -- mandate when the payment succeeds, and cleared either way.
  credential_enc            text,
  credential_iv             text,
  credential_tag            text,
  card_exp_month            integer,
  card_exp_year             integer,

  entry_id                  uuid,
  -- Whether the customer's side (payments' limits and feed) has been told the
  -- outcome. 'none' for a card payment or test mode: nothing to tell.
  customer_side             text NOT NULL DEFAULT 'none',
  failure_code              text,
  failure_message           text,

  settle_after              timestamptz,
  reserve_release_after     timestamptz,
  settled_at                timestamptz,
  reserve_released_at       timestamptz,

  attempts                  integer NOT NULL DEFAULT 0,
  next_attempt_at           timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  succeeded_at              timestamptz,
  updated_at                timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT payments_source        CHECK (source IN ('checkout','api','link','button','pos','invoice','subscription')),
  CONSTRAINT payments_asset         CHECK (asset ~ '^[A-Z]{3}$'),
  CONSTRAINT payments_initiated_by  CHECK (initiated_by IN ('customer','merchant')),
  CONSTRAINT payments_mit_mandate   CHECK (initiated_by = 'customer' OR mandate_id IS NOT NULL),
  CONSTRAINT payments_live_user     CHECK (mode = 'test' OR user_id IS NOT NULL),
  CONSTRAINT payments_parts         CHECK (fee_minor >= 0 AND reserve_minor >= 0 AND net_minor >= 0),
  CONSTRAINT payments_parts_sum     CHECK (status <> 'succeeded' OR fee_minor + reserve_minor + net_minor = amount_minor),
  CONSTRAINT payments_remaining     CHECK (
    fee_remaining_minor BETWEEN 0 AND fee_minor
    AND reserve_remaining_minor BETWEEN 0 AND reserve_minor
    AND pending_remaining_minor BETWEEN 0 AND net_minor
  ),
  CONSTRAINT payments_refunded      CHECK (refunded_minor BETWEEN 0 AND amount_minor),
  CONSTRAINT payments_refund_needs_success CHECK (refunded_minor = 0 OR status = 'succeeded'),
  CONSTRAINT payments_succeeded     CHECK ((status = 'succeeded') = (succeeded_at IS NOT NULL)),
  -- Live money always posts; test money never does (ADR-014 §7).
  CONSTRAINT payments_test_no_ledger CHECK (mode = 'live' OR entry_id IS NULL),
  CONSTRAINT payments_live_ledger   CHECK (mode = 'test' OR status <> 'succeeded' OR entry_id IS NOT NULL),
  CONSTRAINT payments_card_capture  CHECK (method = 'wallet' OR mode = 'test' OR status <> 'succeeded' OR card_capture_id IS NOT NULL),
  CONSTRAINT payments_wallet_no_card CHECK (method = 'card' OR (card_authorization_id IS NULL AND card_capture_id IS NULL)),
  CONSTRAINT payments_failed        CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CONSTRAINT payments_customer_side CHECK (customer_side IN ('none','pending','done')),
  CONSTRAINT payments_last4         CHECK (card_last4 IS NULL OR card_last4 ~ '^[0-9]{4}$'),
  CONSTRAINT payments_credential    CHECK (
    (credential_enc IS NULL) = (credential_iv IS NULL) AND (credential_enc IS NULL) = (credential_tag IS NULL)
    AND (credential_enc IS NULL OR credential_enc NOT LIKE 'tok_%')
  ),
  -- Only a payment still in flight may hold one.
  CONSTRAINT payments_credential_transient CHECK (credential_enc IS NULL OR status IN ('processing','requires_action')),
  CONSTRAINT payments_metadata      CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192),
  CONSTRAINT payments_schedule      CHECK (status <> 'succeeded' OR (settle_after IS NOT NULL AND reserve_release_after IS NOT NULL))
);
-- At most one payment in flight or paid per session: the database, not a
-- read-then-write in the service, is what stops a double click paying twice.
CREATE UNIQUE INDEX IF NOT EXISTS payments_session_live_uq ON merchant.payments (session_id)
  WHERE session_id IS NOT NULL AND status IN ('processing','requires_action','succeeded');
CREATE INDEX IF NOT EXISTS payments_merchant_idx   ON merchant.payments (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_customer_idx   ON merchant.payments (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_user_idx       ON merchant.payments (user_id, created_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payments_unfinished_idx ON merchant.payments (next_attempt_at)
  WHERE status IN ('processing','requires_action') OR customer_side = 'pending';
CREATE INDEX IF NOT EXISTS payments_settle_idx     ON merchant.payments (settle_after)
  WHERE status = 'succeeded' AND settled_at IS NULL;

ALTER TABLE merchant.checkout_sessions
  DROP CONSTRAINT IF EXISTS sessions_payment_fk;
ALTER TABLE merchant.checkout_sessions
  ADD CONSTRAINT sessions_payment_fk FOREIGN KEY (payment_id) REFERENCES merchant.payments(id);

-- --- Refunds ------------------------------------------------------------------------
--
-- The split is stored, not recomputed: it is what S25 posted, and a dispute or
-- a statement later needs to know which bucket each part came from.
CREATE TABLE IF NOT EXISTS merchant.refunds (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id           uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                  merchant.key_mode NOT NULL,
  payment_id            uuid NOT NULL REFERENCES merchant.payments(id),
  status                merchant.refund_status NOT NULL DEFAULT 'processing',
  amount_minor          numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_back_minor        numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_back_minor >= 0),
  from_reserve_minor    numeric(38,0) NOT NULL DEFAULT 0 CHECK (from_reserve_minor >= 0),
  from_pending_minor    numeric(38,0) NOT NULL DEFAULT 0 CHECK (from_pending_minor >= 0),
  from_settled_minor    numeric(38,0) NOT NULL DEFAULT 0 CHECK (from_settled_minor >= 0),
  reason                text,
  entry_id              uuid,
  card_refund_id        uuid,
  customer_side         text NOT NULL DEFAULT 'none',
  failure_code          text,
  failure_message       text,
  requested_by_kind     text NOT NULL,
  requested_by_id       uuid,
  attempts              integer NOT NULL DEFAULT 0,
  next_attempt_at       timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  succeeded_at          timestamptz,
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT refunds_split          CHECK (fee_back_minor + from_reserve_minor + from_pending_minor + from_settled_minor = amount_minor),
  CONSTRAINT refunds_reason         CHECK (reason IS NULL OR char_length(reason) <= 200),
  CONSTRAINT refunds_succeeded      CHECK ((status = 'succeeded') = (succeeded_at IS NOT NULL)),
  CONSTRAINT refunds_failed         CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CONSTRAINT refunds_test_no_ledger CHECK (mode = 'live' OR entry_id IS NULL),
  CONSTRAINT refunds_live_ledger    CHECK (mode = 'test' OR status <> 'succeeded' OR entry_id IS NOT NULL),
  CONSTRAINT refunds_customer_side  CHECK (customer_side IN ('none','pending','done')),
  CONSTRAINT refunds_requested_by   CHECK (requested_by_kind IN ('user','api_key','system'))
);
CREATE INDEX IF NOT EXISTS refunds_payment_idx    ON merchant.refunds (payment_id, created_at);
CREATE INDEX IF NOT EXISTS refunds_merchant_idx   ON merchant.refunds (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS refunds_unfinished_idx ON merchant.refunds (next_attempt_at)
  WHERE status = 'processing' OR customer_side = 'pending';

-- --- Orders ---------------------------------------------------------------------------
--
-- The merchant's view of a sale: what was bought, whether it has been sent,
-- and what the team noted about it. One per successful payment.
CREATE TABLE IF NOT EXISTS merchant.orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id         uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                merchant.key_mode NOT NULL,
  payment_id          uuid NOT NULL REFERENCES merchant.payments(id),
  session_id          uuid REFERENCES merchant.checkout_sessions(id),
  customer_id         uuid REFERENCES merchant.customers(id),
  reference           text,
  asset               text NOT NULL,
  amount_minor        numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  line_items          jsonb NOT NULL DEFAULT '[]',
  fulfillment_status  merchant.fulfillment_status NOT NULL DEFAULT 'unfulfilled',
  fulfilled_at        timestamptz,
  notes               jsonb NOT NULL DEFAULT '[]',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT orders_fulfilled CHECK ((fulfillment_status = 'fulfilled') = (fulfilled_at IS NOT NULL)),
  CONSTRAINT orders_notes     CHECK (jsonb_typeof(notes) = 'array' AND jsonb_array_length(notes) <= 200)
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_payment_uq ON merchant.orders (payment_id);
CREATE INDEX IF NOT EXISTS orders_merchant_idx      ON merchant.orders (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_reference_idx     ON merchant.orders (merchant_id, mode, reference) WHERE reference IS NOT NULL;

-- --- Payment links and static QR codes ----------------------------------------------------
--
-- A reusable way in: a URL to share, or a QR code on a counter. Each visit
-- opens a fresh checkout session. A static QR is a link whose amount the
-- customer types, which is what a printed code at a till needs.
CREATE TABLE IF NOT EXISTS merchant.payment_links (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode              merchant.key_mode NOT NULL,
  kind              text NOT NULL DEFAULT 'link',
  slug              text NOT NULL,
  title             text NOT NULL,
  description       text,
  asset             text NOT NULL,
  amount_minor      numeric(38,0),
  min_amount_minor  numeric(38,0),
  max_amount_minor  numeric(38,0),
  allowed_methods   merchant.payment_method[] NOT NULL DEFAULT '{wallet,card}',
  active            boolean NOT NULL DEFAULT true,
  max_uses          integer,
  uses              integer NOT NULL DEFAULT 0,
  expires_at        timestamptz,
  success_url       text,
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT links_kind    CHECK (kind IN ('link','static_qr')),
  CONSTRAINT links_slug    CHECK (slug ~ '^[A-Za-z0-9]{10}$'),
  CONSTRAINT links_title   CHECK (char_length(title) BETWEEN 1 AND 80),
  CONSTRAINT links_asset   CHECK (asset ~ '^[A-Z]{3}$'),
  -- Either a fixed amount, or a customer-entered one inside an optional range.
  CONSTRAINT links_amount  CHECK (
    (amount_minor IS NOT NULL AND amount_minor > 0 AND min_amount_minor IS NULL AND max_amount_minor IS NULL)
    OR (amount_minor IS NULL AND (min_amount_minor IS NULL OR min_amount_minor > 0)
        AND (max_amount_minor IS NULL OR max_amount_minor >= COALESCE(min_amount_minor, 1)))
  ),
  CONSTRAINT links_static_open CHECK (kind = 'link' OR amount_minor IS NULL),
  CONSTRAINT links_uses    CHECK (uses >= 0 AND (max_uses IS NULL OR (max_uses > 0 AND uses <= max_uses))),
  CONSTRAINT links_methods CHECK (cardinality(allowed_methods) >= 1),
  CONSTRAINT links_url     CHECK (success_url IS NULL OR success_url ~ '^https?://')
);
CREATE UNIQUE INDEX IF NOT EXISTS links_slug_uq     ON merchant.payment_links (slug);
CREATE INDEX IF NOT EXISTS links_merchant_idx       ON merchant.payment_links (merchant_id, mode, created_at DESC);

-- --- Pay buttons -----------------------------------------------------------------------------
--
-- What the JS SDK renders on a merchant's own site. Public by design — the
-- button id is in the page source — so the origins it may be used from are the
-- merchant's to restrict, and the session it opens is priced here, never by
-- the page.
CREATE TABLE IF NOT EXISTS merchant.payment_buttons (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode              merchant.key_mode NOT NULL,
  name              text NOT NULL,
  label             text NOT NULL DEFAULT 'pay',
  description       text,
  asset             text NOT NULL,
  amount_minor      numeric(38,0),
  min_amount_minor  numeric(38,0),
  max_amount_minor  numeric(38,0),
  allowed_methods   merchant.payment_method[] NOT NULL DEFAULT '{wallet,card}',
  allowed_origins   text[] NOT NULL DEFAULT '{}',
  style             jsonb NOT NULL DEFAULT '{}',
  success_url       text,
  active            boolean NOT NULL DEFAULT true,
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT buttons_name    CHECK (char_length(name) BETWEEN 1 AND 60),
  CONSTRAINT buttons_label   CHECK (label IN ('pay','buy','donate','checkout','book')),
  CONSTRAINT buttons_asset   CHECK (asset ~ '^[A-Z]{3}$'),
  CONSTRAINT buttons_amount  CHECK (
    (amount_minor IS NOT NULL AND amount_minor > 0 AND min_amount_minor IS NULL AND max_amount_minor IS NULL)
    OR (amount_minor IS NULL AND (min_amount_minor IS NULL OR min_amount_minor > 0)
        AND (max_amount_minor IS NULL OR max_amount_minor >= COALESCE(min_amount_minor, 1)))
  ),
  CONSTRAINT buttons_origins CHECK (cardinality(allowed_origins) <= 20),
  CONSTRAINT buttons_methods CHECK (cardinality(allowed_methods) >= 1),
  CONSTRAINT buttons_style   CHECK (jsonb_typeof(style) = 'object' AND pg_column_size(style) <= 2048),
  CONSTRAINT buttons_url     CHECK (success_url IS NULL OR success_url ~ '^https?://')
);
CREATE INDEX IF NOT EXISTS buttons_merchant_idx ON merchant.payment_buttons (merchant_id, mode, created_at DESC);

-- --- Checkout settings -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.checkout_settings (
  merchant_id           uuid PRIMARY KEY REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  logo_url              text,
  accent_color          text,
  default_methods       merchant.payment_method[] NOT NULL DEFAULT '{wallet,card}',
  session_ttl_minutes   integer NOT NULL DEFAULT 60,
  collect_email         boolean NOT NULL DEFAULT false,
  custom_message        text,
  terms_url             text,
  updated_by            uuid,
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT settings_logo    CHECK (logo_url IS NULL OR logo_url ~ '^https://'),
  CONSTRAINT settings_color   CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9A-Fa-f]{6}$'),
  CONSTRAINT settings_ttl     CHECK (session_ttl_minutes BETWEEN 5 AND 1440),
  CONSTRAINT settings_message CHECK (custom_message IS NULL OR char_length(custom_message) <= 280),
  CONSTRAINT settings_terms   CHECK (terms_url IS NULL OR terms_url ~ '^https?://'),
  CONSTRAINT settings_methods CHECK (cardinality(default_methods) >= 1)
);

-- --- The merchant event log ---------------------------------------------------------------------
--
-- Everything a merchant's integration may be told, in the shape it is told it:
-- the source the webhook dispatcher (P6.4) delivers from, and the "events"
-- list in the portal. Test-mode events land here too — an integration has to
-- be testable end to end — marked by `mode`. Distinct from the outbox, which
-- carries platform events to other services and never carries test mode.
CREATE TABLE IF NOT EXISTS merchant.merchant_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id   uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode          merchant.key_mode NOT NULL,
  type          text NOT NULL,
  object_id     uuid NOT NULL,
  data          jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT events_type CHECK (type ~ '^[a-z_]+(\.[a-z_]+)+$')
);
CREATE INDEX IF NOT EXISTS events_merchant_idx ON merchant.merchant_events (merchant_id, mode, created_at DESC);

-- --- Server-API idempotency ------------------------------------------------------------------------
--
-- P06 §API: "Idempotency on charge/refund". A retried request with the same
-- key and body gets the first answer; the same key with a different body is a
-- 409. Scoped per merchant and mode, so a test key and a live key never share
-- an answer.
CREATE TABLE IF NOT EXISTS merchant.api_idempotency (
  merchant_id   uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode          merchant.key_mode NOT NULL,
  route         text NOT NULL,
  key           text NOT NULL,
  fingerprint   text NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, mode, route, key),

  CONSTRAINT idem_key_shape CHECK (key ~ '^[A-Za-z0-9._:-]{8,255}$'),
  CONSTRAINT idem_complete  CHECK ((status_code IS NULL) = (response IS NULL))
);
CREATE INDEX IF NOT EXISTS idem_created_idx ON merchant.api_idempotency (created_at);
