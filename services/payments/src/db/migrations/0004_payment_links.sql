-- Payment links with guest checkout (M03 §4, §5, §8).

DO $$ BEGIN
  CREATE TYPE link_status AS ENUM ('active','paid','cancelled','expired');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS payment_links (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payee_user_id  uuid NOT NULL,
  asset          text NOT NULL,
  -- NULL means the payer chooses. A tip jar and an invoice are the same object
  -- with and without this column set.
  amount_minor   numeric(38,0) CHECK (amount_minor IS NULL OR amount_minor > 0),
  -- A reusable link stays open after being paid; a one-time link closes.
  reusable       boolean NOT NULL DEFAULT false,
  status         link_status NOT NULL DEFAULT 'active',
  title          text,
  note           text,
  expires_at     timestamptz NOT NULL,
  cancelled_at   timestamptz,
  -- Running totals, so the list screen does not aggregate on every render.
  paid_count     integer NOT NULL DEFAULT 0,
  paid_total_minor numeric(38,0) NOT NULL DEFAULT 0 CHECK (paid_total_minor >= 0),
  idempotency_key text NOT NULL,
  trace_id       text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS links_idem_uq
  ON payment_links (payee_user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS links_payee_idx
  ON payment_links (payee_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS links_status_idx ON payment_links (status);

-- The token is *not* stored. It is derived from the id and expiry and signed,
-- so there is nothing to leak from a database dump — and no second thing that
-- can fall out of sync with the row it names.

/**
 * One payment against a link.
 *
 * Separate from `payments` because a guest has no user account and therefore no
 * `from_user_id`, which that table requires. Keeping them apart also means the
 * guest path cannot accidentally inherit the P2P table's assumptions — every
 * one of which is about two registered users.
 */
CREATE TABLE IF NOT EXISTS link_payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id       uuid NOT NULL REFERENCES payment_links(id),
  -- NULL for a guest. The event catalogue models the same distinction with an
  -- explicit null `payerUserId` plus `guest: true`.
  payer_user_id uuid,
  guest         boolean NOT NULL DEFAULT false,
  -- Optional, self-declared, and never verified. Kept only so a receipt can say
  -- who paid; deliberately not treated as identity.
  guest_name    text,
  guest_email   text,
  asset         text NOT NULL,
  amount_minor  numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_minor     numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  entry_id      uuid,
  -- For a registered payer this is the `payments` row; a guest has none.
  payment_id    uuid,
  idempotency_key text NOT NULL,
  trace_id      text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT link_payments_guest_has_no_payer
    CHECK ((guest AND payer_user_id IS NULL) OR (NOT guest AND payer_user_id IS NOT NULL))
);

-- Idempotency is scoped to the link, not to a user, because a guest has no user
-- to scope it to.
CREATE UNIQUE INDEX IF NOT EXISTS link_payments_idem_uq
  ON link_payments (link_id, idempotency_key);
CREATE INDEX IF NOT EXISTS link_payments_link_idx
  ON link_payments (link_id, created_at DESC);
CREATE INDEX IF NOT EXISTS link_payments_payer_idx
  ON link_payments (payer_user_id) WHERE payer_user_id IS NOT NULL;
