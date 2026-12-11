-- Bank rails: virtual IBANs and outbound transfers (M03 §4, §5).

DO $$ BEGIN
  CREATE TYPE transfer_rail AS ENUM ('instant','wire');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- Matches `bankTransferStatus` in @finfusion/events. `settled` and `returned`
-- are terminal; `failed` means the rail refused it before it ever moved.
DO $$ BEGIN
  CREATE TYPE transfer_status AS ENUM ('initiated','processing','settled','returned','failed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- One virtual IBAN per user (M03 §5: `ibans(user_id, iban, title)`).
CREATE TABLE IF NOT EXISTS ibans (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  iban       text NOT NULL,
  -- The account holder name other banks would see on a title fetch.
  title      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One per user, and globally unique. The IBAN is derived deterministically from
-- the user id, so re-issuing is a no-op rather than a way to end up with two
-- accounts pointing at one person — but the constraint is what makes that true
-- under a race, not the derivation.
CREATE UNIQUE INDEX IF NOT EXISTS ibans_user_uq ON ibans (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS ibans_iban_uq ON ibans (iban);

CREATE TABLE IF NOT EXISTS transfers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL,
  rail               transfer_rail NOT NULL,
  status             transfer_status NOT NULL DEFAULT 'initiated',
  asset              text NOT NULL,
  amount_minor       numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_minor          numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  usd_minor          numeric(38,0) NOT NULL DEFAULT 0 CHECK (usd_minor >= 0),

  beneficiary_iban   text NOT NULL,
  -- Snapshotted at initiation, not looked up later: the whole point of title
  -- fetch is that the sender saw *this* name and approved it. If the bank
  -- renames the account tomorrow, the record of what was confirmed must not
  -- silently change with it.
  beneficiary_title  text NOT NULL,
  beneficiary_bank   text,

  -- The rail's own identifier, for reconciliation against its statement.
  external_ref       text,
  eta_at             timestamptz,
  -- When the simulator should next move this transfer along. NULL once terminal.
  next_advance_at    timestamptz,

  -- Journal entries in the money service, one per posting scheme stage.
  hold_entry_id      uuid,   -- S6
  settle_entry_id    uuid,   -- S7
  return_entry_id    uuid,   -- S8

  failure_reason     text,
  idempotency_key    text NOT NULL,
  request_hash       text NOT NULL,
  trace_id           text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  -- A settled transfer must have posted its settlement entry; a returned one
  -- must have posted its return. Enforced here because "status says settled but
  -- no money moved" is precisely the inconsistency that would be invisible.
  CONSTRAINT transfers_settled_has_entry
    CHECK (status <> 'settled' OR settle_entry_id IS NOT NULL),
  CONSTRAINT transfers_returned_has_entry
    CHECK (status <> 'returned' OR return_entry_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS transfers_idem_uq
  ON transfers (user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS transfers_user_idx ON transfers (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS transfers_status_idx ON transfers (status);
-- The advancer polls "what is due?"; without this it scans every transfer ever.
CREATE INDEX IF NOT EXISTS transfers_due_idx
  ON transfers (next_advance_at)
  WHERE next_advance_at IS NOT NULL;

-- Append-only status history (P03: "append-only status-history tables").
CREATE TABLE IF NOT EXISTS transfer_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq         bigserial NOT NULL,
  transfer_id uuid NOT NULL REFERENCES transfers(id),
  from_status transfer_status,
  to_status   transfer_status NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transfer_history_idx
  ON transfer_status_history (transfer_id, seq);

DROP TRIGGER IF EXISTS transfer_history_append_only ON transfer_status_history;
CREATE TRIGGER transfer_history_append_only
  BEFORE UPDATE OR DELETE ON transfer_status_history
  FOR EACH ROW EXECUTE FUNCTION payments.reject_history_mutation();

-- Reconciliation records (M03 §4).
--
-- What the rail says happened, stored separately from what we posted. Keeping
-- them apart is the entire point: reconciliation compares two independent
-- accounts of the same event, and a single row that serves as both cannot
-- disagree with itself.
CREATE TABLE IF NOT EXISTS rail_reconciliation (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id   uuid NOT NULL REFERENCES transfers(id),
  external_ref  text NOT NULL,
  rail          transfer_rail NOT NULL,
  -- The rail's figures, as reported.
  reported_status transfer_status NOT NULL,
  reported_amount_minor numeric(38,0) NOT NULL,
  reported_fee_minor    numeric(38,0) NOT NULL DEFAULT 0,
  reported_at   timestamptz NOT NULL DEFAULT now(),
  -- Set once checked against our ledger entries (M13 does the checking).
  matched       boolean,
  discrepancy   text
);
CREATE UNIQUE INDEX IF NOT EXISTS rail_recon_ref_uq
  ON rail_reconciliation (external_ref, reported_status);
CREATE INDEX IF NOT EXISTS rail_recon_transfer_idx
  ON rail_reconciliation (transfer_id);
CREATE INDEX IF NOT EXISTS rail_recon_unmatched_idx
  ON rail_reconciliation (matched) WHERE matched IS NOT TRUE;
