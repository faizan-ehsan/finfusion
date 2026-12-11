-- P7.3 — the outbox's second destination: the engagement service (ADR-019).
--
-- Rewards react to events this service already publishes — a bill paid, a
-- top-up, a P2P send. They are forwarded by their own loop with their own
-- retry, so a reward is never lost because a notification failed, and a
-- notification is never sent twice because a reward did.
--
-- Rows already in the outbox are marked forwarded: rewards begin with the
-- events after this migration, not with the platform's whole history.

-- Every existing row reads as forwarded through a *fast default*: `now()` is
-- evaluated once, here, and kept in the catalogue rather than written into each
-- row — so this is instant however large the outbox is. (The first version
-- updated every row and held the service's boot for three minutes on the
-- development outbox.) The default is dropped at once, so new rows are NULL:
-- waiting to be forwarded.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS forwarded_at timestamptz DEFAULT now();
ALTER TABLE outbox ALTER COLUMN forwarded_at DROP DEFAULT;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS forward_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS forward_error text;


CREATE INDEX IF NOT EXISTS outbox_forward_due_idx ON outbox (created_at)
  WHERE forwarded_at IS NULL AND topic IN ('bill.paid', 'topup.completed', 'pay.p2p.sent');
