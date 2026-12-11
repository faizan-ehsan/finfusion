-- P7.3 — the outbox's second destination: the engagement service (ADR-019).
--
-- A payment to a business earns the customer loyalty points and counts toward
-- their missions and a referral's first payment. Forwarded by its own loop with
-- its own retry, apart from the webhook and notification relay. Rows already in
-- the outbox are marked forwarded: rewards begin after this migration.

-- Every existing row reads as forwarded through a *fast default*: `now()` is
-- evaluated once, here, and kept in the catalogue rather than written into each
-- row — so this is instant however large the outbox is. (The first version
-- updated every row and held the service's boot for three minutes on the
-- development outbox.) The default is dropped at once, so new rows are NULL:
-- waiting to be forwarded.
ALTER TABLE merchant.outbox ADD COLUMN IF NOT EXISTS forwarded_at timestamptz DEFAULT now();
ALTER TABLE merchant.outbox ALTER COLUMN forwarded_at DROP DEFAULT;
ALTER TABLE merchant.outbox ADD COLUMN IF NOT EXISTS forward_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE merchant.outbox ADD COLUMN IF NOT EXISTS forward_error text;


CREATE INDEX IF NOT EXISTS merchant_outbox_forward_due_idx ON merchant.outbox (created_at)
  WHERE forwarded_at IS NULL AND topic = 'merchant.payment.succeeded';
