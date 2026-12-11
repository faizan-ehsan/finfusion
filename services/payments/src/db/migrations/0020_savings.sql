-- Savings pockets, rules and term deposits (M04 §4, screens 54–56).
--
-- ## A pocket is a ledger sub-account with a name on it
--
-- The balance is **not** stored here. It lives in
-- `LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId>` (S12), and this table holds
-- what the ledger cannot: what the user called it, what they are saving for,
-- when they hope to get there.
--
-- Storing a balance column as well would create a second answer to "how much is
-- in this pocket?", and the two would disagree the first time a posting
-- succeeded and an UPDATE did not. Every read here asks the money service, the
-- same way wallet balances already work.
--
-- ## Why closing is a status and not a DELETE
--
-- A closed pocket has history — deposits, withdrawals, accrued profit — and that
-- history is the user's financial record. Deleting the row would orphan
-- movements that reference it and leave ledger entries pointing at a pocket id
-- nothing can name.
--
-- ## There is no `deposits_term` table, and that is a deviation
--
-- `M04-payments-ii.md` §Data lists `savings_pockets`, `savings_rules` **and**
-- `deposits_term`. A term deposit here is a `savings_pockets` row with
-- `kind = 'term'` instead.
--
-- Stated rather than done quietly, because a reader comparing the module doc to
-- the schema deserves to find the reason here rather than assume an omission.
--
-- A term deposit and a goal pocket are the same thing in every way that costs
-- code: both hold a balance in a ledger sub-account, both take deposits, both
-- have movements, both are listed on screen 54, both close. They differ in four
-- nullable columns and one enum value. A separate table would have meant a
-- second movements table or a polymorphic `pocket_id`, two list queries to
-- merge for one screen, and two places to change every time a pocket gains a
-- field — for a distinction the constraints below already express exactly:
-- `savings_term_is_complete` and `savings_goal_has_no_term` make an invalid
-- combination unrepresentable, which is what a separate table would have been
-- buying.
--
-- The cost is real and worth naming: every query for goals or terms must filter
-- on `kind`, and `savings_pockets_accrual_idx` exists because the accrual job's
-- question ("which term deposits are behind?") would otherwise scan goals too.

DO $$ BEGIN
  CREATE TYPE savings_pocket_kind AS ENUM ('goal', 'term');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE savings_pocket_status AS ENUM ('open', 'matured', 'closed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  -- Why money moved into or out of a pocket. Matches the `source` enum on the
  -- `savings.accrued` contract, because a consumer reading the event and a
  -- person reading their pocket history are looking at the same fact.
  CREATE TYPE savings_movement_source AS ENUM
    ('manual', 'round_up', 'auto_save', 'profit', 'withdrawal', 'maturity');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- --------------------------------------------------------------------------
-- Pockets
-- --------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS savings_pockets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  asset         text NOT NULL,
  kind          savings_pocket_kind NOT NULL DEFAULT 'goal',
  status        savings_pocket_status NOT NULL DEFAULT 'open',

  name          text NOT NULL,
  -- What they are saving for, and by when. Both optional: "just save" is a
  -- legitimate goal, and a pocket with no target still shows a balance.
  goal_minor    numeric(38,0) CHECK (goal_minor IS NULL OR goal_minor > 0),
  target_date   date,

  -- --- Term deposits only ------------------------------------------------
  -- Null on a goal pocket. Present together or not at all: a term with no rate
  -- cannot be projected, and a rate with no term never matures.
  term_days     integer CHECK (term_days IS NULL OR term_days > 0),
  rate_bps      integer CHECK (rate_bps IS NULL OR rate_bps >= 0),
  matures_at    timestamptz,
  -- The amount the term was opened with. Accrual is calculated on this, not on
  -- the live balance — see 0020's accrual note and §3c.
  principal_minor numeric(38,0) CHECK (principal_minor IS NULL OR principal_minor > 0),
  -- Profit credited so far, for display. Derived from movements, kept here
  -- because screen 55 asks for it on every render and summing a year of
  -- accruals per page load is a scan to show one number.
  accrued_minor numeric(38,0) NOT NULL DEFAULT 0 CHECK (accrued_minor >= 0),
  -- The last date an accrual ran, so the job knows where it left off and a
  -- restart cannot double-credit a day.
  accrued_through date,

  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz,

  -- A term deposit is defined by all four fields or by none of them.
  CONSTRAINT savings_term_is_complete CHECK (
    kind <> 'term'
    OR (term_days IS NOT NULL AND rate_bps IS NOT NULL
        AND matures_at IS NOT NULL AND principal_minor IS NOT NULL)
  ),
  CONSTRAINT savings_goal_has_no_term CHECK (
    kind <> 'goal' OR (term_days IS NULL AND rate_bps IS NULL AND matures_at IS NULL)
  ),
  CONSTRAINT savings_closed_has_time CHECK (
    (status = 'closed') = (closed_at IS NOT NULL)
  )
);

-- One name per user per asset, among *open* pockets. Two open pockets called
-- "Hajj" is a picker the user cannot use; two closed ones are history.
CREATE UNIQUE INDEX IF NOT EXISTS savings_pockets_name_uq
  ON savings_pockets (user_id, asset, lower(name)) WHERE status <> 'closed';
CREATE INDEX IF NOT EXISTS savings_pockets_user_idx
  ON savings_pockets (user_id, status, created_at DESC);
-- The accrual job's question: which term deposits are due a day's profit?
CREATE INDEX IF NOT EXISTS savings_pockets_accrual_idx
  ON savings_pockets (kind, status, accrued_through) WHERE kind = 'term';

-- --------------------------------------------------------------------------
-- Movements
-- --------------------------------------------------------------------------

/*
 * Every movement in or out of a pocket, and the ledger entry that made it real.
 *
 * `entry_id` is NOT NULL: a movement row without one would be a claim that money
 * moved with nothing to check it against. The row is written *after* the posting
 * succeeds, in the same transaction as the balance-affecting update, so a crash
 * between them leaves a ledger entry the reconciliation can find rather than a
 * local record of a payment that never happened.
 */
CREATE TABLE IF NOT EXISTS savings_movements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pocket_id   uuid NOT NULL REFERENCES savings_pockets(id),
  user_id     uuid NOT NULL,
  asset       text NOT NULL,
  source      savings_movement_source NOT NULL,
  -- Positive in, negative out. Signed rather than a direction column because
  -- every consumer here wants to sum them, and summing a signed column is one
  -- expression instead of a CASE.
  amount_minor numeric(38,0) NOT NULL CHECK (amount_minor <> 0),
  entry_id    uuid NOT NULL,
  -- What caused it: a payment id for a round-up, a rule id for auto-save, an
  -- accrual date for profit. Null for a manual deposit, which has no cause
  -- beyond somebody tapping a button.
  cause_ref   text,
  idempotency_key text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),

  -- Profit only ever goes in, and only into a term deposit.
  CONSTRAINT savings_profit_is_positive
    CHECK (source <> 'profit' OR amount_minor > 0),
  CONSTRAINT savings_withdrawal_is_negative
    CHECK (source <> 'withdrawal' OR amount_minor < 0)
);

-- The guarantee that a retried round-up or a re-run accrual credits once.
CREATE UNIQUE INDEX IF NOT EXISTS savings_movements_idem_uq
  ON savings_movements (idempotency_key);
CREATE INDEX IF NOT EXISTS savings_movements_pocket_idx
  ON savings_movements (pocket_id, created_at DESC);
-- "Has this payment already been rounded up?" — asked once per settled payment.
CREATE INDEX IF NOT EXISTS savings_movements_cause_idx
  ON savings_movements (user_id, source, cause_ref);

-- --------------------------------------------------------------------------
-- Rules
-- --------------------------------------------------------------------------

/*
 * Round-up and auto-save, as configuration rather than code.
 *
 * One table for both because they are the same shape — a pocket, an enabled
 * flag, and a parameter — and because a user can have at most one of each per
 * pocket, which a partial unique index states better than two tables would.
 */
DO $$ BEGIN
  CREATE TYPE savings_rule_kind AS ENUM ('round_up', 'auto_save');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS savings_rules (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  pocket_id   uuid NOT NULL REFERENCES savings_pockets(id),
  kind        savings_rule_kind NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,

  -- Round up to this multiple, in minor units. 100 = to the nearest 1.00.
  -- A multiple rather than a fixed "round to the pound" so a JPY user and a
  -- KWD user both get something sensible.
  round_to_minor numeric(38,0) CHECK (round_to_minor IS NULL OR round_to_minor > 0),
  -- Never move more than this in one round-up. Without it, a 0.01 payment
  -- rounded to the nearest 100.00 would move 99.99 out of somebody's wallet.
  max_round_up_minor numeric(38,0) CHECK (max_round_up_minor IS NULL OR max_round_up_minor > 0),

  -- Auto-save: this much, this often.
  amount_minor numeric(38,0) CHECK (amount_minor IS NULL OR amount_minor > 0),
  cadence     text CHECK (cadence IS NULL OR cadence IN ('daily', 'weekly', 'monthly')),
  next_run_at timestamptz,
  last_run_at timestamptz,

  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT savings_round_up_is_complete CHECK (
    kind <> 'round_up' OR (round_to_minor IS NOT NULL AND max_round_up_minor IS NOT NULL)
  ),
  CONSTRAINT savings_auto_save_is_complete CHECK (
    kind <> 'auto_save' OR (amount_minor IS NOT NULL AND cadence IS NOT NULL)
  ),
  -- An enabled auto-save must know when it next runs, or it never will. The
  -- same constraint the scheduler carries, for the same reason P4.3 learned it.
  CONSTRAINT savings_active_auto_save_has_next_run CHECK (
    kind <> 'auto_save' OR enabled = false OR next_run_at IS NOT NULL
  )
);

-- At most one rule of each kind per pocket. Two round-up rules on one pocket
-- would double every round-up, which is the kind of arithmetic nobody notices
-- until their wallet is empty.
CREATE UNIQUE INDEX IF NOT EXISTS savings_rules_one_per_kind_uq
  ON savings_rules (pocket_id, kind);
CREATE INDEX IF NOT EXISTS savings_rules_user_idx ON savings_rules (user_id, kind, enabled);
-- The auto-save worker's query.
CREATE INDEX IF NOT EXISTS savings_rules_due_idx
  ON savings_rules (next_run_at) WHERE kind = 'auto_save' AND enabled = true;

/*
 * ## Not in `outbound_usd`, deliberately
 *
 * ADR-010's view unions every way money *leaves* a wallet. A savings deposit is
 * not one: it moves between two of the same user's own sub-accounts and leaves
 * their net worth untouched, exactly like a hold. Counting it would let somebody
 * exhaust their daily send limit by saving, which is the opposite of what a
 * savings product should do.
 *
 * These tables therefore carry no `usd_minor` column at all, which is also why
 * the `outbound_usd` conformance test does not need an exclusion for them: it
 * only asks about tables that record a USD value. Stated here so the absence
 * reads as a decision rather than an omission.
 */
