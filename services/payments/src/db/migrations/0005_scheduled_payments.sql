-- Scheduled, recurring and future-dated payments (M03 §4, §5, §8).

DO $$ BEGIN
  CREATE TYPE schedule_status AS ENUM ('active','paused','completed','cancelled');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE schedule_run_status AS ENUM ('pending','succeeded','failed','skipped');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS scheduled_payments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  status            schedule_status NOT NULL DEFAULT 'active',

  -- M03 §5 names this column `cron`. A structured rule is stored instead:
  -- { freq, interval, hour, minute, timezone, weekday?, dayOfMonth?, month? }.
  --
  -- Cron cannot express "the 31st, or the last day if the month is shorter" —
  -- `0 9 31 * *` simply does not fire in April, June, September or November.
  -- For a rent payment that is a silent missed payment four times a year. The
  -- deviation is deliberate and recorded in docs/demos/phase-3.md.
  recurrence        jsonb NOT NULL,

  -- What to pay: { kind: 'p2p'|'bank', ... }. Snapshotted at creation, so
  -- editing a contact later cannot silently redirect a standing instruction.
  template          jsonb NOT NULL,

  asset             text NOT NULL,
  amount_minor      numeric(38,0) NOT NULL CHECK (amount_minor > 0),

  start_at          timestamptz NOT NULL,
  end_at            timestamptz,
  max_occurrences   integer CHECK (max_occurrences IS NULL OR max_occurrences > 0),
  occurrences       integer NOT NULL DEFAULT 0,

  next_run_at       timestamptz,
  last_run_at       timestamptz,
  -- Consecutive failed runs. A schedule that keeps failing is paused rather
  -- than left to retry forever against an account that clearly cannot pay.
  consecutive_failures integer NOT NULL DEFAULT 0,

  -- Whether the user satisfied step-up when creating this instruction.
  --
  -- A run happens with nobody present, so step-up cannot be satisfied at
  -- execution time. Requiring it at *creation* is what stops "schedule it"
  -- becoming a way to send money that would otherwise need re-authentication.
  authorised_with_step_up boolean NOT NULL DEFAULT false,

  name              text,
  note              text,
  idempotency_key   text NOT NULL,
  trace_id          text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  -- An active schedule must know when it next runs; a finished one must not.
  CONSTRAINT schedules_active_has_next_run
    CHECK (status <> 'active' OR next_run_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS schedules_idem_uq
  ON scheduled_payments (user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS schedules_user_idx
  ON scheduled_payments (user_id, created_at DESC);
-- The executor asks "what is due?"; without this it scans every schedule.
CREATE INDEX IF NOT EXISTS schedules_due_idx
  ON scheduled_payments (next_run_at)
  WHERE status = 'active';

/**
 * One occurrence of one schedule.
 *
 * This table *is* the exactly-once guarantee. `occurrence` is the scheduled
 * instant truncated to the minute, and the unique index below means two
 * executors racing on the same due schedule cannot both insert it — one gets
 * the row, the other gets a constraint violation and stops. No leader election,
 * advisory lock or queue delivery guarantee is load-bearing for correctness;
 * they only reduce wasted work.
 */
CREATE TABLE IF NOT EXISTS scheduled_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id    uuid NOT NULL REFERENCES scheduled_payments(id) ON DELETE CASCADE,
  occurrence     text NOT NULL,
  status         schedule_run_status NOT NULL DEFAULT 'pending',
  attempts       integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  -- The payment this run produced, once it succeeds.
  payment_id     uuid,
  entry_id       uuid,
  failure_reason text,
  scheduled_for  timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT runs_succeeded_has_payment
    CHECK (status <> 'succeeded' OR payment_id IS NOT NULL)
);

-- The line that makes "exactly once" true.
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_runs_occurrence_uq
  ON scheduled_runs (schedule_id, occurrence);
CREATE INDEX IF NOT EXISTS scheduled_runs_schedule_idx
  ON scheduled_runs (schedule_id, scheduled_for DESC);
-- Retries are picked up by "pending and due".
CREATE INDEX IF NOT EXISTS scheduled_runs_retry_idx
  ON scheduled_runs (next_attempt_at)
  WHERE status = 'pending';
