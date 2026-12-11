-- P5.10 — the expiry job can no longer be starved by rows it cannot release.
--
-- `releaseExpired()` took any fifty due authorizations, with no ORDER BY, and
-- only logged a failure. A row whose release failed was therefore eligible again
-- on the next tick, forever. Fifty such rows fill every batch, and from then on
-- no *other* authorization is ever released — which means cardholders' money
-- stays held past the seven days the product promises them.
--
-- It happened. P5.10 found 83 expired authorizations the live job had failed on
-- every 15 seconds for up to five days — 1,950 warnings in one run's log — each
-- failing with "Insufficient funds in …:HELD: balance 0". They were created by
-- integration suites against a fake ledger (the shared-database gap in
-- known-gaps.md), so their holds never existed in the real one. But the
-- mechanism does not care why a release fails: any fifty permanent failures,
-- from any cause, stop expiry for everyone.
--
-- Same shape, and same cure, as the outbox: count attempts, keep the error,
-- stop after a cap, try fresh rows first, and put the parked count on a gauge so
-- a person is told. See `AuthorizationsService.releaseExpired`.

ALTER TABLE cards.authorizations
  ADD COLUMN IF NOT EXISTS release_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS release_error    text;

ALTER TABLE cards.authorizations
  DROP CONSTRAINT IF EXISTS auth_release_attempts_nonneg;
ALTER TABLE cards.authorizations
  ADD CONSTRAINT auth_release_attempts_nonneg CHECK (release_attempts >= 0);

-- The job's query: open, due, not parked — least-tried first.
CREATE INDEX IF NOT EXISTS auth_expiry_due_idx
  ON cards.authorizations (release_attempts, expires_at)
  WHERE status IN ('approved', 'partially_captured');
