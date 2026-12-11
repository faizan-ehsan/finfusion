-- Payments I — P2P sends (search_path = payments).
--
-- This service stores the *intent and policy* around a movement; the money the
-- movement represents lives only in the money service's ledger. `entry_id` is
-- the join between the two, and it is the one field that must never be
-- overwritten once set.

DO $$ BEGIN
  CREATE TYPE payment_kind AS ENUM ('p2p','link','request','scheduled');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE payment_status AS ENUM ('pending','settled','failed','reversed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- How the sender identified the recipient. Recorded because M12's fraud
-- features need it and because it cannot be reconstructed after the fact: once
-- the payment exists, a QR scan and a typed @tag look identical.
DO $$ BEGIN
  CREATE TYPE recipient_channel AS ENUM ('tag','email','phone','qr','link','contact');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            payment_kind NOT NULL DEFAULT 'p2p',
  from_user_id    uuid NOT NULL,
  to_user_id      uuid NOT NULL,
  asset           text NOT NULL,
  amount_minor    numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_minor       numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  -- USD cents at the mid rate *at the time of the send*, snapshotted so that
  -- rolling daily/monthly limits are one SUM instead of re-valuing history at
  -- today's rate — which would make yesterday's compliant payment retroactively
  -- breach a limit the moment a currency moved.
  usd_minor       numeric(38,0) NOT NULL DEFAULT 0 CHECK (usd_minor >= 0),
  status          payment_status NOT NULL DEFAULT 'pending',
  channel         recipient_channel NOT NULL DEFAULT 'tag',
  note            text,
  -- The money service's journal entry, once the postings land. NULL means the
  -- ledger has not confirmed yet — never that no money moved.
  entry_id        uuid,
  idempotency_key text NOT NULL,
  -- Fingerprint of the request that first used this key. A replay carrying a
  -- different body is a client bug (or an attack) and must 409 rather than
  -- silently returning someone else's payment.
  request_hash    text NOT NULL,
  trace_id        text,
  failure_reason  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- A fee can never swallow the whole transfer (ledger invariant I2 would
  -- reject the posting anyway; failing here gives a better error).
  CONSTRAINT payments_fee_lt_amount CHECK (fee_minor < amount_minor),
  CONSTRAINT payments_no_self_send CHECK (from_user_id <> to_user_id)
);

-- Idempotency is scoped to the sender: two users choosing the same key must not
-- collide, and a key must not be reusable by anyone but its owner.
CREATE UNIQUE INDEX IF NOT EXISTS payments_idem_uq
  ON payments (from_user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS payments_from_idx ON payments (from_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_to_idx   ON payments (to_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_status_idx ON payments (status);
-- Velocity checks scan "this sender, last hour"; without this they table-scan.
CREATE INDEX IF NOT EXISTS payments_velocity_idx ON payments (from_user_id, created_at);

-- M03 §5: append-only status history.
CREATE TABLE IF NOT EXISTS payment_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Monotonic ordering key. `created_at` is not enough: two transitions written
  -- microseconds apart can share a timestamp, and "what happened in what order"
  -- is the entire point of a status history.
  seq         bigserial NOT NULL,
  payment_id  uuid NOT NULL REFERENCES payments(id),
  from_status payment_status,
  to_status   payment_status NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_history_payment_idx
  ON payment_status_history (payment_id, seq);

-- Physically append-only, the same way the ledger's journal is: a status
-- history that can be rewritten is not evidence of anything.
CREATE OR REPLACE FUNCTION payments.reject_history_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'payment_status_history is append-only (attempted %)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS payment_history_append_only ON payment_status_history;
CREATE TRIGGER payment_history_append_only
  BEFORE UPDATE OR DELETE ON payment_status_history
  FOR EACH ROW EXECUTE FUNCTION payments.reject_history_mutation();

-- Transactional outbox, same contract as the money service's: written in the
-- same transaction as the state change, drained by a relay.
CREATE TABLE IF NOT EXISTS outbox (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox (published_at, created_at);
