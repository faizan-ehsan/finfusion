-- Auto-pay rules, their run log, and bill reminders (M04 §4, P04 §Backend).
--
-- Three tables because they answer three different questions: what the user
-- asked for, what happened when we tried, and what we have already told them.
-- Folding the last two together would make "did we remind them?" depend on a
-- rule existing, and reminders are for *saved billers*, most of which have no
-- rule.

DO $$ BEGIN
  CREATE TYPE autopay_status AS ENUM ('active','paused','cancelled');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE autopay_run_status AS ENUM ('pending','succeeded','failed','skipped');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS autopay_rules (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL,
  biller_id          text NOT NULL,
  -- Snapshotted like bills.biller_name, and for the same reason: the rule the
  -- user approved named *this* biller.
  biller_name        text,
  reference          text NOT NULL,
  asset              text NOT NULL DEFAULT 'USD',

  -- The cap, per payment. Enforced on the server at execution time, never
  -- trusted from the client at run time — the client is not present at run
  -- time. A bill above this is left unpaid and the user is told, because the
  -- case this exists for is a utility billing ten times the usual amount.
  max_amount_minor   numeric(38,0) NOT NULL CHECK (max_amount_minor > 0),

  -- How early to pay, relative to the bill's due date. Bounded: 0 means "on the
  -- due date" and 28 is a whole billing cycle, beyond which "early" stops
  -- meaning anything.
  pay_days_before    integer NOT NULL DEFAULT 3 CHECK (pay_days_before BETWEEN 0 AND 28),

  status             autopay_status NOT NULL DEFAULT 'active',

  -- Consecutive *failed* periods. A rule against an account that plainly cannot
  -- pay should stop and say so, not retry monthly forever while the user
  -- believes their electricity is handled.
  consecutive_failures integer NOT NULL DEFAULT 0,

  last_run_at        timestamptz,
  last_bill_id       uuid,
  last_error         text,

  -- When the runner should next look at this rule. The queue field.
  next_check_at      timestamptz,

  idempotency_key    text NOT NULL,
  trace_id           text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  -- An active rule must know when it is next examined; a paused or cancelled
  -- one must not sit in the queue. Same shape as schedules_active_has_next_run,
  -- and for the same reason: a rule with no next check is one nobody would
  -- notice had stopped.
  CONSTRAINT autopay_active_has_next_check
    CHECK (status <> 'active' OR next_check_at IS NOT NULL)
);

-- One rule per billed account. Two active rules on the same consumer number
-- would race each other for the same bill every month; the loser's failure
-- would look like a bug.
--
-- Partial, so cancelling a rule frees the reference for a new one rather than
-- leaving the user unable to re-create what they just deleted.
CREATE UNIQUE INDEX IF NOT EXISTS autopay_rules_account_uq
  ON autopay_rules (user_id, biller_id, reference)
  WHERE status <> 'cancelled';

-- Creation idempotency, mirroring every other money-adjacent write here.
CREATE UNIQUE INDEX IF NOT EXISTS autopay_rules_idem_uq
  ON autopay_rules (user_id, idempotency_key);

-- The runner's index: due rules, oldest first.
CREATE INDEX IF NOT EXISTS autopay_rules_due_idx
  ON autopay_rules (next_check_at)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS autopay_rules_user_idx
  ON autopay_rules (user_id, created_at DESC);

-- One row per rule per billing period.
--
-- This unique index is what makes auto-paying the same period twice
-- **impossible** rather than merely unlikely — the same job the
-- (schedule_id, occurrence) index does for standing orders. Two runners racing
-- on one due rule both try to claim the period; one wins the insert and the
-- other gets a constraint violation and moves on.
--
-- The row is claimed `pending` and updated in place on retry, rather than a new
-- row per attempt, precisely so the claim survives the retries.
CREATE TABLE IF NOT EXISTS autopay_runs (
  id              bigserial PRIMARY KEY,
  rule_id         uuid NOT NULL REFERENCES autopay_rules(id) ON DELETE CASCADE,
  -- The biller's billing period, e.g. 2026-08. Not a timestamp: "this month's
  -- electricity bill" is the thing being paid once, and two runs a day apart
  -- inside one period are the same payment.
  period          text NOT NULL,
  status          autopay_run_status NOT NULL DEFAULT 'pending',
  bill_id         uuid,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  -- Why, in words fit to show a person. "The bill was 412.50, above your 200.00
  -- limit" is actionable; "skipped" is not.
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS autopay_runs_period_uq
  ON autopay_runs (rule_id, period);

CREATE INDEX IF NOT EXISTS autopay_runs_retry_idx
  ON autopay_runs (next_attempt_at)
  WHERE status = 'pending';

-- What we have already told the user about.
--
-- Keyed on the *bill*, not on the reminder: one reminder per billing period per
-- billed account, made impossible to duplicate by the index rather than checked
-- for. A reminder job that fires twice — and a timer that retries is exactly
-- what P3 established one does — must not send two messages.
CREATE TABLE IF NOT EXISTS bill_reminders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  biller_id   text NOT NULL,
  reference   text NOT NULL,
  period      text NOT NULL,
  due_date    timestamptz NOT NULL,
  sent_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS bill_reminders_uq
  ON bill_reminders (user_id, biller_id, reference, period);

CREATE INDEX IF NOT EXISTS bill_reminders_user_idx
  ON bill_reminders (user_id, sent_at DESC);

-- Whether the biller reported the bill already settled, at the moment it was
-- fetched.
--
-- 0008 put this in the `bill.fetched` event and then threw it away, so the API
-- view and the history screen could not say "this one is already paid" — a
-- state screen 36 has to render. Auto-pay is what exposed it: the runner has to
-- know not to pay something the biller says is settled, and deriving it from a
-- `failed` row's reason text would be reading a sentence as a flag.
ALTER TABLE bills ADD COLUMN IF NOT EXISTS already_paid boolean NOT NULL DEFAULT false;
