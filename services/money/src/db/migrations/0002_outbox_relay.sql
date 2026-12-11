-- M02 §4: the outbox is now actually drained by OutboxRelay, so it needs
-- delivery bookkeeping. attempts/last_error make a stuck event visible rather
-- than silently undelivered (which is what happened before this migration:
-- fx.alert.fired rows piled up and no user was ever notified).

ALTER TABLE money.outbox
  ADD COLUMN IF NOT EXISTS attempts    integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error  text;

-- Partial index: the relay only ever scans undelivered rows, oldest first.
CREATE INDEX IF NOT EXISTS outbox_pending_idx
  ON money.outbox (published_at, created_at);
