-- International remittance: quotes, transfers, and the timeline (M04 §4,
-- screens 43-44).
--
-- ## Corridors are not here, deliberately
--
-- P04 §Data lists `corridors` among the tables and asks to seed them. They live
-- in `RemittanceGateway` instead, for the reason 0008 recorded when billers went
-- the same way: a catalogue row with no engine behind it is a route the UI
-- offers and the quote engine cannot price. This is the third catalogue to make
-- that call (billers, operators, corridors) and it is recorded in the phase doc
-- as a deviation rather than left to be discovered.
--
-- What is here is everything with a *lifecycle*. A quote expires; a transfer
-- moves through states and must be able to say when and why.

DO $$ BEGIN
  CREATE TYPE remittance_status AS ENUM (
    'quoted','funded','compliance_hold','processing','delivered','refunded','failed'
  );
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE delivery_method AS ENUM ('wallet','bank','cash_pickup');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- --------------------------------------------------------------------------
-- Quotes
-- --------------------------------------------------------------------------

/*
 * A price, promised for a short time.
 *
 * Stored rather than recomputed at funding, and that is the whole point: the
 * rate a person was shown is the rate they get. Recomputing at confirm time
 * would make the number on the review screen decorative, which is precisely
 * what "Wise-style transparency" (P04 §Outputs) is a reaction to.
 *
 * Both the mid rate and our rate are kept. A quote that records only the rate
 * charged cannot answer "what was the spread on this?" six months later, and
 * that is the question a transparency claim has to survive.
 */
CREATE TABLE IF NOT EXISTS remittance_quotes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  corridor_id       text NOT NULL,
  send_asset        text NOT NULL,
  receive_asset     text NOT NULL,
  delivery          delivery_method NOT NULL,
  send_minor        numeric(38,0) NOT NULL CHECK (send_minor > 0),
  fee_minor         numeric(38,0) NOT NULL CHECK (fee_minor >= 0),
  receive_minor     numeric(38,0) NOT NULL CHECK (receive_minor > 0),
  -- Receive-asset minor units per one major unit of the send asset.
  mid_rate_minor    numeric(38,0) NOT NULL,
  rate_minor        numeric(38,0) NOT NULL,
  spread_bps        integer NOT NULL,
  estimated_minutes integer NOT NULL,
  usd_minor         numeric(38,0) NOT NULL DEFAULT 0,
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),

  -- Our rate can never be better than the market's. If it is, the spread has
  -- been applied the wrong way round — an error worth catching in the database
  -- rather than in a quarterly reconciliation.
  CONSTRAINT quotes_rate_not_above_mid CHECK (rate_minor <= mid_rate_minor)
);

CREATE INDEX IF NOT EXISTS remittance_quotes_user_idx
  ON remittance_quotes (user_id, created_at DESC);

-- --------------------------------------------------------------------------
-- Remittances
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS remittances (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  quote_id          uuid NOT NULL REFERENCES remittance_quotes(id),
  corridor_id       text NOT NULL,

  send_asset        text NOT NULL,
  receive_asset     text NOT NULL,
  delivery          delivery_method NOT NULL,
  send_minor        numeric(38,0) NOT NULL CHECK (send_minor > 0),
  fee_minor         numeric(38,0) NOT NULL CHECK (fee_minor >= 0),
  receive_minor     numeric(38,0) NOT NULL CHECK (receive_minor > 0),
  rate_minor        numeric(38,0) NOT NULL,
  usd_minor         numeric(38,0) NOT NULL DEFAULT 0,

  -- Snapshotted from the quote at funding. A repriced corridor must not rewrite
  -- what somebody already agreed to.
  recipient_name    text NOT NULL,
  -- Whatever the delivery method needs: an IBAN, a wallet handle, a phone
  -- number for cash pickup. Kept as one text column rather than three nullable
  -- ones because exactly one is meaningful per row and which one is decided by
  -- `delivery`.
  recipient_detail  text NOT NULL,
  -- Set only for `wallet` delivery, when the recipient holds a FinFusion
  -- account. Null for bank and cash pickup, where no user exists to name.
  recipient_user_id uuid,

  status            remittance_status NOT NULL DEFAULT 'funded',
  counterparty_id   uuid,
  partner_ref       text,
  failure_reason    text,
  compliance_reason text,

  -- Three entries, because S14 and S15 are three postings across two currencies.
  fund_entry_id     uuid,   -- S14: reserve the gross
  out_entry_id      uuid,   -- S15 leg 1: send currency leaves
  in_entry_id       uuid,   -- S15 leg 2: receive currency owed
  refund_entry_id   uuid,   -- release of the hold when it does not go

  attempts          integer NOT NULL DEFAULT 0,
  next_advance_at   timestamptz,
  idempotency_key   text NOT NULL,
  trace_id          text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  delivered_at      timestamptz,

  -- A delivered transfer must have posted both legs. "Delivered but the money
  -- never left" is exactly the inconsistency that would otherwise be invisible,
  -- and it is the one a recipient would discover for us.
  CONSTRAINT remittances_delivered_has_both_legs
    CHECK (status <> 'delivered' OR (out_entry_id IS NOT NULL AND in_entry_id IS NOT NULL)),

  -- A refunded transfer must have released the hold, or the sender's money is
  -- still frozen behind a row that says it came back.
  CONSTRAINT remittances_refunded_has_release
    CHECK (status <> 'refunded' OR refund_entry_id IS NOT NULL),

  -- Wallet delivery names a user; the other two cannot.
  CONSTRAINT remittances_wallet_has_user
    CHECK (delivery <> 'wallet' OR recipient_user_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS remittances_idem_uq
  ON remittances (user_id, idempotency_key);

-- One remittance per quote. A quote is a price for *a* transfer; funding it
-- twice would honour one price for two.
CREATE UNIQUE INDEX IF NOT EXISTS remittances_quote_uq ON remittances (quote_id);

CREATE INDEX IF NOT EXISTS remittances_user_idx ON remittances (user_id, created_at DESC);
-- P04 §Data asks for an index on remittance status; scoped with the due time,
-- since "what should the machine advance next" is the query that runs most.
CREATE INDEX IF NOT EXISTS remittances_status_idx ON remittances (status, next_advance_at);

/*
 * The tracking timeline (screen 44).
 *
 * Append-only, like every other status history here, and carrying the
 * corridor's own stage label rather than only the enum: "With the receiving
 * bank" is what a person needs to see, and it does not map one-to-one onto
 * `processing`.
 */
CREATE TABLE IF NOT EXISTS remittance_events (
  id            bigserial PRIMARY KEY,
  remittance_id uuid NOT NULL REFERENCES remittances(id) ON DELETE CASCADE,
  from_status   remittance_status,
  to_status     remittance_status NOT NULL,
  stage         text,
  reason        text,
  occurred_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS remittance_events_idx
  ON remittance_events (remittance_id, occurred_at);

DROP TRIGGER IF EXISTS remittance_events_append_only ON remittance_events;
CREATE TRIGGER remittance_events_append_only
  BEFORE UPDATE OR DELETE ON remittance_events
  FOR EACH ROW EXECUTE FUNCTION payments.reject_history_mutation();

-- --------------------------------------------------------------------------
-- Limits (ADR-010)
-- --------------------------------------------------------------------------

/*
 * A sixth way money leaves a wallet.
 *
 * Counted from `funded` onward: a `quoted` remittance has moved nothing and is
 * often abandoned, so counting quotes against somebody's daily limit would let
 * window-shopping exhaust their ability to send. A `refunded` one is excluded
 * for the same reason a returned bank transfer is — the money came back, and
 * holding it against them would punish them for the partner's decision.
 */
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
  WHERE r.status IN ('funded', 'compliance_hold', 'processing', 'delivered');
