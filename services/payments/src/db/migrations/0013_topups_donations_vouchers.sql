-- Top-ups, donations and vouchers (M04 §4, P04 §Backend, screens 39-42).
--
-- Three tables rather than one "purchases" table with a kind column. They look
-- similar and are not: a top-up names a phone number the payer may not own, a
-- donation is given away and needs a receipt with the donor's name on it, and a
-- voucher is a bearer instrument that somebody else redeems. Folding them
-- together would mean three sets of nullable columns and a check constraint per
-- kind — the shape you get by starting from the ledger entry rather than from
-- what the user did.
--
-- The operator, bundle and cause catalogues are code (`OperatorGateway`), for
-- the reason recorded in 0008: a table that can drift from the generator offers
-- bundles the generator does not price.

DO $$ BEGIN
  CREATE TYPE topup_status AS ENUM ('pending','completed','failed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE voucher_status AS ENUM ('issued','redeemed','expired','void');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- --------------------------------------------------------------------------
-- Top-ups
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS topups (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL,
  operator_id      text NOT NULL,
  -- Snapshotted, like bills.biller_name: the user approved *this* operator.
  operator_name    text NOT NULL,
  -- E.164 without the `+`. Stored normalised so two spellings of one number are
  -- one number for history, saved numbers and analytics.
  msisdn           text NOT NULL,
  -- Null for a plain balance top-up; set when a bundle was bought. The bundle's
  -- price is copied into amount_minor, so a repriced bundle cannot rewrite what
  -- somebody already paid.
  bundle_id        text,
  bundle_name      text,
  international    boolean NOT NULL DEFAULT false,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_minor        numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  usd_minor        numeric(38,0) NOT NULL DEFAULT 0,
  counterparty_id  uuid,
  status           topup_status NOT NULL DEFAULT 'pending',
  -- What the operator would have handed back, for a support call.
  operator_ref     text,
  entry_id         uuid,
  failure_reason   text,
  idempotency_key  text NOT NULL,
  trace_id         text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);

-- The constraint that makes a double top-up impossible rather than merely
-- refused, mirroring payments_idem_uq and bills_idem_uq.
CREATE UNIQUE INDEX IF NOT EXISTS topups_idem_uq ON topups (user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS topups_user_created_idx ON topups (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS topups_msisdn_idx ON topups (msisdn, created_at DESC);

/* Numbers the user tops up regularly — "saved numbers" on screen 39. */
CREATE TABLE IF NOT EXISTS saved_numbers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  msisdn      text NOT NULL,
  label       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS saved_numbers_uq ON saved_numbers (user_id, msisdn);

-- --------------------------------------------------------------------------
-- Donations
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS donations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL,
  cause_id         text NOT NULL,
  cause_name       text NOT NULL,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  usd_minor        numeric(38,0) NOT NULL DEFAULT 0,
  counterparty_id  uuid,
  -- Anonymous to the *cause*, never to us: the receipt still names the donor,
  -- because a donation receipt with no name on it is useless for the one thing
  -- people keep them for.
  anonymous        boolean NOT NULL DEFAULT false,
  recurring        boolean NOT NULL DEFAULT false,
  status           topup_status NOT NULL DEFAULT 'pending',
  entry_id         uuid,
  failure_reason   text,
  idempotency_key  text NOT NULL,
  trace_id         text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS donations_idem_uq ON donations (user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS donations_user_created_idx ON donations (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS donations_cause_idx ON donations (cause_id, created_at DESC);

-- --------------------------------------------------------------------------
-- Vouchers
-- --------------------------------------------------------------------------

/*
 * A voucher is a bearer instrument: whoever holds the code holds the money.
 *
 * So the code is **not stored**. `code_hash` is a SHA-256 of the code and
 * `code_prefix` is the first group, purely so the UI can render
 * `FIN-4K2P-••••-••••` in a list. The full code is returned exactly once, at
 * purchase, and cannot be recovered afterwards — which is the same promise a
 * scratch card makes, and the reason a database leak here is not a payout.
 *
 * `redeemed_by_user_id` is deliberately unconstrained against the buyer: the
 * gift case (P04 §Outputs) is the normal one, not the exception.
 */
CREATE TABLE IF NOT EXISTS vouchers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_user_id       uuid NOT NULL,
  code_hash           text NOT NULL,
  code_prefix         text NOT NULL,
  asset               text NOT NULL,
  amount_minor        numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  usd_minor           numeric(38,0) NOT NULL DEFAULT 0,
  status              voucher_status NOT NULL DEFAULT 'issued',
  note                text,
  redeemed_by_user_id uuid,
  redeemed_at         timestamptz,
  expires_at          timestamptz,
  purchase_entry_id   uuid,
  redeem_entry_id     uuid,
  idempotency_key     text NOT NULL,
  trace_id            text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  -- A redeemed voucher must record who redeemed it and when. "Status says
  -- redeemed but nobody holds it" is precisely the inconsistency that would be
  -- invisible, and it is how a voucher gets spent twice.
  CONSTRAINT vouchers_redeemed_has_holder
    CHECK (status <> 'redeemed' OR (redeemed_by_user_id IS NOT NULL AND redeem_entry_id IS NOT NULL))
);

-- One voucher per code. This is the index that makes a collision impossible
-- rather than improbable, and it is checked on every insert regardless of how
-- good the random source is believed to be.
CREATE UNIQUE INDEX IF NOT EXISTS vouchers_code_uq ON vouchers (code_hash);
CREATE UNIQUE INDEX IF NOT EXISTS vouchers_idem_uq ON vouchers (buyer_user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS vouchers_buyer_idx ON vouchers (buyer_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS vouchers_holder_idx ON vouchers (redeemed_by_user_id, redeemed_at DESC);

-- --------------------------------------------------------------------------
-- Limits (ADR-010)
-- --------------------------------------------------------------------------

/*
 * Three more ways money leaves a wallet, so three more branches in the view the
 * tier limits read. Without this the `outbound-usd` conformance test fails by
 * design — a table carrying `usd_minor` that is not in the view and not
 * declared out is exactly what it exists to catch.
 *
 * A voucher **purchase** counts: money left the wallet. A voucher
 * **redemption** does not, and must not — it is money arriving, and counting it
 * against the redeemer's spending limit would penalise somebody for being given
 * a gift. That asymmetry is why vouchers appear once, keyed on the buyer.
 */
CREATE OR REPLACE VIEW outbound_usd AS
  SELECT 'payment'::text AS source, p.id, p.from_user_id AS user_id,
         p.to_user_id AS counterparty_id, p.usd_minor, p.created_at
  FROM payments p
  WHERE p.status IN ('pending', 'settled')

  UNION ALL

  SELECT 'transfer'::text, t.id, t.user_id, t.counterparty_id, t.usd_minor, t.created_at
  FROM transfers t
  WHERE t.status IN ('initiated', 'processing', 'settled')

  UNION ALL

  SELECT 'bill'::text, b.id, b.user_id, b.counterparty_id, b.usd_minor, b.created_at
  FROM bills b
  WHERE b.status = 'paid'

  UNION ALL

  SELECT 'topup'::text, tu.id, tu.user_id, tu.counterparty_id, tu.usd_minor, tu.created_at
  FROM topups tu
  WHERE tu.status IN ('pending', 'completed')

  UNION ALL

  SELECT 'donation'::text, d.id, d.user_id, d.counterparty_id, d.usd_minor, d.created_at
  FROM donations d
  WHERE d.status IN ('pending', 'completed')

  UNION ALL

  SELECT 'voucher'::text, v.id, v.buyer_user_id, NULL::uuid, v.usd_minor, v.created_at
  FROM vouchers v
  WHERE v.status IN ('issued', 'redeemed');
