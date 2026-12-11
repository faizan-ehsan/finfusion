-- One place that knows what a user has sent out.
--
-- ## The gap this closes
--
-- `RiskService` enforces the tier daily/monthly caps and the hourly velocity
-- count by summing `payments.payments`. That was correct in M02, when a P2P send
-- was the only way value left an account. M03 added bank transfers in their own
-- table and M04 adds bills in another, and neither is visible to those sums.
--
-- The effect is a limit bypass, not a reporting inaccuracy: a tier-0 user who
-- has spent their $500 daily allowance on P2P is refused the next P2P dollar and
-- may still wire out any amount the rail cap allows, because the daily query
-- cannot see the wire. The same is true of every counterparty check — a bank
-- account paid weekly is "first time" on every send, so step-up is demanded from
-- people who have done nothing new.
--
-- Adding a third UNION branch to three hand-written queries is how the gap
-- appeared in the first place, and P4 adds five more outbound movements
-- (top-ups, donations, vouchers, remittances, payouts). So this is a view: one
-- definition, and a test that fails when a table carrying `usd_minor` is not in
-- it.
--
-- ## Why the counterparty is stored rather than derived
--
-- The "have you paid them before" check keys on a pseudo-user id derived from a
-- SHA-256 of the IBAN or of biller+reference (`policy/counterparty.ts`).
-- Recomputing that in SQL would mean two implementations of one hash, which is
-- the duplication that produced this bug's cousin elsewhere. Storing what the
-- service already computed keeps exactly one.

-- Transfers written before this migration have no counterparty recorded, and it
-- cannot be backfilled here: the derivation is a keyed hash in application code,
-- not an expression. NULL is the honest value — "not known" — and it never
-- equals anything, so an old transfer simply does not count as a prior payment
-- rather than wrongly counting as one.
ALTER TABLE transfers ADD COLUMN IF NOT EXISTS counterparty_id uuid;

ALTER TABLE bills ADD COLUMN IF NOT EXISTS counterparty_id uuid;

-- The USD value at the time of the movement, snapshotted exactly as `payments`
-- and `transfers` already snapshot theirs. Not recomputed at read time: a limit
-- that changes retroactively because a rate moved is not a limit anyone can
-- reason about.
ALTER TABLE bills ADD COLUMN IF NOT EXISTS usd_minor numeric(38,0) NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS transfers_counterparty_idx
  ON transfers (user_id, counterparty_id);
CREATE INDEX IF NOT EXISTS bills_counterparty_idx
  ON bills (user_id, counterparty_id);

-- Every movement that takes value out of a user's wallet, in one shape.
--
-- Which statuses count is a judgement per source, and each is deliberate:
--
--   payments   pending + settled — in flight still commits the money.
--   transfers  initiated + processing + settled. `returned` is excluded: the
--              money came back, and holding a returned wire against someone's
--              daily allowance would punish them for the bank's decision.
--   bills      paid only. A fetch moves nothing; it is a lookup.
CREATE OR REPLACE VIEW outbound_usd AS
  SELECT
    'payment'::text AS source,
    p.id,
    p.from_user_id  AS user_id,
    p.to_user_id    AS counterparty_id,
    p.usd_minor,
    p.created_at
  FROM payments p
  WHERE p.status IN ('pending', 'settled')

  UNION ALL

  SELECT
    'transfer'::text,
    t.id,
    t.user_id,
    t.counterparty_id,
    t.usd_minor,
    t.created_at
  FROM transfers t
  WHERE t.status IN ('initiated', 'processing', 'settled')

  UNION ALL

  SELECT
    'bill'::text,
    b.id,
    b.user_id,
    b.counterparty_id,
    b.usd_minor,
    b.created_at
  FROM bills b
  WHERE b.status = 'paid';
