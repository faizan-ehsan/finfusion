-- Mass payouts: batches, items, and the per-item status history (M04 §4,
-- screens 46-47).
--
-- ## The batch posts nothing
--
-- §3d settled this in P4.2 and the schema enforces it: there is no entry id on
-- `payout_batches`, and there never should be. Each item is one payment — S2 to
-- a wallet, S6/S7 to a bank — and the reconciliation report is built from the
-- items' own entries, so it can only ever agree with the ledger. A batch-level
-- posting would create a second source of truth about the same money, and
-- reconciling a batch against its own summary proves nothing.
--
-- ## Why `row_number` is a column and not just an ordering
--
-- It is the user's own line number in the file they uploaded, and it is
-- load-bearing twice over: it is what a validation error points at ("row 47:
-- unknown recipient"), and it is half of the idempotency key
-- `payout:<batchId>:<rowNumber>` that §3d specifies. Re-running a partially
-- failed batch therefore retries exactly what did not post, and re-uploading the
-- same file cannot pay anyone twice.

-- A payout item is an ordinary payment with a different origin, so it joins the
-- kinds that already exist for exactly that purpose (`link`, `request`,
-- `scheduled`). It is not a new posting scheme — §3d — and the ledger sees the
-- same S2 a person tapping Send produces. What the kind buys is the ability to
-- answer "was this paid by hand or by a batch?" in the feed, on a receipt, and
-- in an audit, without a join to a table the ledger does not know about.
ALTER TYPE payment_kind ADD VALUE IF NOT EXISTS 'payout';

DO $$ BEGIN
  CREATE TYPE payout_batch_status AS ENUM (
    'validating','invalid','awaiting_approval','queued','processing','completed','failed','cancelled'
  );
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  -- `skipped` is not a failure. It is a row that was correct and deliberately
  -- not paid — a cancelled batch, or a duplicate destination the uploader chose
  -- to drop — and a reconciliation that lumped it in with failures would
  -- overstate what went wrong.
  CREATE TYPE payout_item_status AS ENUM ('pending','paid','failed','skipped');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE payout_destination AS ENUM ('wallet','bank');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- --------------------------------------------------------------------------
-- Batches
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS payout_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL,
  source          text NOT NULL CHECK (source IN ('csv','api')),
  -- What the uploader called their file. Shown back to them, never trusted:
  -- it is echoed into the reconciliation filename after sanitising.
  filename        text,
  asset           text NOT NULL,
  status          payout_batch_status NOT NULL DEFAULT 'validating',

  -- Counts, maintained as items settle. Denormalised on purpose: screen 47's
  -- progress bar asks for them on a timer, and counting 10,000 items per poll
  -- is a table scan to render a number that changes by one.
  item_count      integer NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  paid_count      integer NOT NULL DEFAULT 0 CHECK (paid_count >= 0),
  failed_count    integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  skipped_count   integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),

  -- The sum of accepted rows, in minor units, and what was actually paid.
  -- Both kept: "you asked to send 40,000 and 39,150 went" is the sentence a
  -- partial batch has to be able to say.
  total_minor     numeric(38,0) NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  paid_minor      numeric(38,0) NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  usd_minor       numeric(38,0) NOT NULL DEFAULT 0,

  -- Rows rejected before the batch was ever accepted, kept as JSON so screen
  -- 46's validation table can show the user their own file back with errors
  -- against line numbers. Not a table: these rows never became items, they have
  -- no lifecycle, and they are read once.
  rejected        jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- P04 §Security: "payout batch requires step-up + optional dual-approval for
  -- business". The approver is a *different* user id; a batch that could
  -- approve itself would make dual approval a formality.
  requires_approval boolean NOT NULL DEFAULT false,
  approved_by     uuid,
  approved_at     timestamptz,

  failure_reason  text,
  idempotency_key text NOT NULL,
  trace_id        text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,

  -- Counts can never exceed the batch. A batch reporting more paid items than
  -- it contains is arithmetic nobody would notice until it was quoted at
  -- somebody.
  CONSTRAINT payout_counts_within_total
    CHECK (paid_count + failed_count + skipped_count <= item_count),

  -- An approved batch names who approved it, and it is never the person who
  -- created it. This is the dual-approval control, in the one place that cannot
  -- be bypassed by calling a different endpoint.
  CONSTRAINT payout_approval_is_complete
    CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CONSTRAINT payout_approver_is_not_the_creator
    CHECK (approved_by IS NULL OR approved_by <> user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS payout_batches_idem_uq
  ON payout_batches (user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS payout_batches_user_idx
  ON payout_batches (user_id, created_at DESC);
-- M04 §Data asks for an index on batch status; scoped so the worker's question
-- ("what is queued?") is the one it answers fastest.
CREATE INDEX IF NOT EXISTS payout_batches_status_idx ON payout_batches (status, created_at);

-- --------------------------------------------------------------------------
-- Items
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS payout_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id       uuid NOT NULL REFERENCES payout_batches(id) ON DELETE CASCADE,
  -- The uploader's own line number, 1-based, counting the header as row 1 so
  -- an error message matches what they see in their spreadsheet.
  row_number     integer NOT NULL CHECK (row_number > 0),

  destination    payout_destination NOT NULL,
  -- The handle or IBAN exactly as uploaded, kept for the reconciliation report:
  -- the person reading it needs to match rows against the file they sent, not
  -- against what we resolved them to.
  recipient_ref  text NOT NULL,
  recipient_name text,
  -- Resolved at validation time for wallet rows. Null for bank rows, which have
  -- no user behind them.
  recipient_user_id uuid,

  asset          text NOT NULL,
  amount_minor   numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  usd_minor      numeric(38,0) NOT NULL DEFAULT 0,
  reference      text,

  status         payout_item_status NOT NULL DEFAULT 'pending',
  -- Null when the item never posted. §3d: "a failure with an entry id would be
  -- claiming money moved."
  entry_id       uuid,
  -- The payment or transfer this item became, so the item can be traced to the
  -- ordinary record of it rather than duplicating one.
  payment_id     uuid,
  transfer_id    uuid,
  error          text,
  attempts       integer NOT NULL DEFAULT 0,
  idempotency_key text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,

  -- A paid item moved money and must say where. This is the constraint that
  -- makes the reconciliation report trustworthy: every `paid` row has an entry
  -- in the ledger to check it against.
  CONSTRAINT payout_paid_has_entry
    CHECK (status <> 'paid' OR entry_id IS NOT NULL),
  -- And the reverse: a failure that carried an entry id would be claiming money
  -- moved when §3d says nothing was posted at all.
  CONSTRAINT payout_failed_has_no_entry
    CHECK (status <> 'failed' OR entry_id IS NULL),
  -- A failure without a reason is a row nobody can act on. The uploader's whole
  -- remedy is reading this column.
  CONSTRAINT payout_failed_has_reason
    CHECK (status <> 'failed' OR error IS NOT NULL),
  -- A bank row has no user; a wallet row must have one by the time it is paid.
  CONSTRAINT payout_bank_has_no_user
    CHECK (destination <> 'bank' OR recipient_user_id IS NULL)
);

-- One item per row per batch. Two rows claiming line 12 of the same file would
-- make `payout:<batchId>:12` ambiguous — and that key is the only thing standing
-- between a retry and paying somebody twice.
CREATE UNIQUE INDEX IF NOT EXISTS payout_items_row_uq
  ON payout_items (batch_id, row_number);
CREATE UNIQUE INDEX IF NOT EXISTS payout_items_idem_uq
  ON payout_items (batch_id, idempotency_key);
-- The worker's query: what in this batch still needs doing.
CREATE INDEX IF NOT EXISTS payout_items_pending_idx
  ON payout_items (batch_id, status, row_number);

/*
 * Per-item status history.
 *
 * Append-only, like every other status history in this schema. It exists
 * because a retried item overwrites `status` and `error`, and "it failed, then
 * succeeded on the third attempt" is a different story from "it succeeded" —
 * one of them is worth investigating before the next payroll run.
 */
CREATE TABLE IF NOT EXISTS payout_item_events (
  id          bigserial PRIMARY KEY,
  item_id     uuid NOT NULL REFERENCES payout_items(id) ON DELETE CASCADE,
  from_status payout_item_status,
  to_status   payout_item_status NOT NULL,
  reason      text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payout_item_events_idx
  ON payout_item_events (item_id, occurred_at);

DROP TRIGGER IF EXISTS payout_item_events_append_only ON payout_item_events;
CREATE TRIGGER payout_item_events_append_only
  BEFORE UPDATE OR DELETE ON payout_item_events
  FOR EACH ROW EXECUTE FUNCTION payments.reject_history_mutation();
