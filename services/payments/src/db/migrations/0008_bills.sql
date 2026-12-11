-- Bill payments and saved billers (M04 §5).
--
-- The biller *catalogue* is not a table. It lives in `BillerGateway` as code,
-- because the simulator generates bills from it deterministically and a
-- catalogue that could drift from the generator would produce bills for billers
-- that no longer exist. M13's admin screen edits it through the gateway, not by
-- writing rows behind the generator's back.

DO $$ BEGIN
  CREATE TYPE bill_status AS ENUM ('fetched','paid','failed','expired');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS bills (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  biller_id         text NOT NULL,
  category          text NOT NULL,
  -- The consumer number as the user typed it. Support cases arrive quoting
  -- this, and it is what a person can read off a paper bill.
  reference         text NOT NULL,
  -- Snapshotted from the biller at fetch time, never re-read at payment.
  -- A bill whose amount changed between looking and paying must not silently
  -- charge the new figure; the payment re-fetches and refuses if it moved.
  customer_name     text NOT NULL,
  period            text NOT NULL,
  amount_minor      numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  surcharge_minor   numeric(38,0) NOT NULL DEFAULT 0 CHECK (surcharge_minor >= 0),
  fee_minor         numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  asset             text NOT NULL,
  due_date          timestamptz NOT NULL,
  status            bill_status NOT NULL DEFAULT 'fetched',
  -- Set when an auto-pay rule paid this rather than a person (P4.4).
  autopay_rule_id   uuid,
  entry_id          uuid,
  failure_reason    text,
  idempotency_key   text NOT NULL,
  trace_id          text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  paid_at           timestamptz
);

-- The constraint that makes paying the same bill twice impossible rather than
-- merely rejected. Mirrors `transfers_idem_uq`: a read-then-write check can be
-- raced by a concurrent retry, a unique index cannot.
CREATE UNIQUE INDEX IF NOT EXISTS bills_idem_uq
  ON bills (user_id, idempotency_key);

-- M04 §5 asks for an index on bills(reference). Scoped by biller too, since a
-- reference is only unique within one biller — two utilities may both issue
-- consumer number 12345.
CREATE INDEX IF NOT EXISTS bills_biller_reference_idx
  ON bills (biller_id, reference);

CREATE INDEX IF NOT EXISTS bills_user_created_idx
  ON bills (user_id, created_at DESC);

-- Append-only history, as every other status machine here keeps one.
CREATE TABLE IF NOT EXISTS bill_status_history (
  id          bigserial PRIMARY KEY,
  bill_id     uuid NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  from_status bill_status,
  to_status   bill_status NOT NULL,
  reason      text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bill_history_bill_idx
  ON bill_status_history (bill_id, occurred_at);

CREATE TABLE IF NOT EXISTS saved_billers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  biller_id   text NOT NULL,
  reference   text NOT NULL,
  -- What the user calls it: "Home electricity", "Mum's phone".
  nickname    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Saving the same reference at the same biller twice is a duplicate, not a
-- second bill to pay.
CREATE UNIQUE INDEX IF NOT EXISTS saved_billers_uq
  ON saved_billers (user_id, biller_id, reference);
