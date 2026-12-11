-- Request money + split bills (M03 §5: "payment_requests(items[]), splits").
--
-- Modelled as one request with N items rather than a `requests` table plus a
-- separate `splits` table. A split *is* a request whose amounts were derived
-- from a total instead of typed per person — same lifecycle, same participants,
-- same reminders, same detail screen (`/request/[id]` shows both). Two tables
-- would mean two of everything and a join to answer "who still owes me?".

DO $$ BEGIN
  CREATE TYPE request_kind AS ENUM ('single','split');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- `partial` is first-class, not derived: the screens spec lists
-- pending/partial/complete, and a split where three of four have paid is a
-- meaningfully different thing to show than one where nobody has.
DO $$ BEGIN
  CREATE TYPE request_status AS ENUM ('pending','partial','completed','cancelled','expired');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE request_item_status AS ENUM ('pending','paid','declined','cancelled');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE split_method AS ENUM ('even','custom','shares');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS payment_requests (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_user_id uuid NOT NULL,
  kind              request_kind NOT NULL DEFAULT 'single',
  asset             text NOT NULL,
  -- The whole ask. For a split this is the bill; for a single request it is the
  -- sum of what each person was asked for.
  total_minor       numeric(38,0) NOT NULL CHECK (total_minor > 0),
  -- USD cents at creation, so requests can be reported on alongside payments
  -- without re-valuing history at today's rate.
  usd_minor         numeric(38,0) NOT NULL DEFAULT 0 CHECK (usd_minor >= 0),
  split_method      split_method,
  status            request_status NOT NULL DEFAULT 'pending',
  note              text,
  expires_at        timestamptz,
  cancelled_at      timestamptz,
  idempotency_key   text NOT NULL,
  request_hash      text NOT NULL,
  trace_id          text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- A split without a method would be unexplainable after the fact; a single
  -- request with one would be a lie about how the number was reached.
  CONSTRAINT requests_split_has_method
    CHECK ((kind = 'split') = (split_method IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS requests_idem_uq
  ON payment_requests (requester_user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS requests_requester_idx
  ON payment_requests (requester_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS requests_status_idx ON payment_requests (status);
-- The expiry sweep scans open requests past their date; without this it scans
-- every request ever made.
CREATE INDEX IF NOT EXISTS requests_expiry_idx
  ON payment_requests (expires_at)
  WHERE status IN ('pending','partial');

CREATE TABLE IF NOT EXISTS payment_request_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id     uuid NOT NULL REFERENCES payment_requests(id) ON DELETE CASCADE,
  -- Null for an open request that anyone holding the link may settle
  -- (the event catalogue models this as an empty `toUserIds`).
  payee_user_id  uuid,
  amount_minor   numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  status         request_item_status NOT NULL DEFAULT 'pending',
  -- Set when this item is settled. The join to the money that actually moved.
  payment_id     uuid,
  declined_at    timestamptz,
  reminded_at    timestamptz,
  reminder_count integer NOT NULL DEFAULT 0,
  -- Order the organiser listed them in. Even-split remainders go to the
  -- earliest positions, so this has to be stable and stored, not implied by
  -- whatever order a SELECT happens to return.
  position       integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS request_items_request_idx
  ON payment_request_items (request_id, position);
-- "What am I being asked to pay?" — the incoming-requests list.
CREATE INDEX IF NOT EXISTS request_items_payee_idx
  ON payment_request_items (payee_user_id, status);

-- One person cannot be asked twice in the same request: it would show as two
-- rows on the detail screen and double-count in the progress bar.
CREATE UNIQUE INDEX IF NOT EXISTS request_items_unique_payee
  ON payment_request_items (request_id, payee_user_id)
  WHERE payee_user_id IS NOT NULL;
