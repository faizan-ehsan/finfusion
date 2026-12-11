-- PDF receipts, stored in MinIO (M03 §4, §5, §9).

DO $$ BEGIN
  CREATE TYPE receipt_status AS ENUM ('pending','ready','failed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

/**
 * One receipt per activity item.
 *
 * M03 §5 names this `receipts(payment_id, s3_key)`. It carries a *kind* as well,
 * because the activity feed spans payments, bank transfers and guest link
 * payments, and those live in three different tables — a bare `payment_id`
 * would have no way to reference a transfer.
 *
 * The row is created `pending` the moment the movement completes and filled in
 * by the worker. That ordering is deliberate: it means "has a receipt been
 * asked for?" and "is it ready?" are two different questions with two different
 * answers, so the API can honestly say `202 Accepted` while one is being made
 * rather than pretending nothing exists.
 */
CREATE TABLE IF NOT EXISTS receipts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- What this receipt is for. `subject_id` points into payments, transfers or
  -- link_payments depending on `subject_kind`.
  subject_kind   text NOT NULL CHECK (subject_kind IN ('payment','transfer','link_payment')),
  subject_id     uuid NOT NULL,
  /**
   * Who this receipt is *for*.
   *
   * There is one row per (movement, party), not one per movement. The same
   * payment is "sent" to one person and "received" by the other, and a receipt
   * is a document written from someone's point of view — a single shared PDF
   * would have to be wrong for one of the two people reading it.
   */
  user_id        uuid NOT NULL,

  status         receipt_status NOT NULL DEFAULT 'pending',
  storage_key    text,
  bytes          integer,
  -- Lets a re-render be compared against what was served before. A receipt that
  -- silently changes after the fact is worse than one that fails to generate.
  sha256         text,

  attempts       integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  failure_reason text,

  generated_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT receipts_ready_has_key
    CHECK (status <> 'ready' OR (storage_key IS NOT NULL AND sha256 IS NOT NULL))
);

-- One receipt per movement *per party*. Two rows for the same pair would mean
-- two documents claiming to describe one payment to one person.
CREATE UNIQUE INDEX IF NOT EXISTS receipts_subject_uq
  ON receipts (subject_kind, subject_id, user_id);
CREATE INDEX IF NOT EXISTS receipts_user_idx ON receipts (user_id, created_at DESC);
-- The worker asks "what still needs generating?"
CREATE INDEX IF NOT EXISTS receipts_pending_idx
  ON receipts (next_attempt_at)
  WHERE status = 'pending';
