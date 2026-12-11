-- P6.7 — a business's withdrawal arriving in its owner's wallet.
--
-- The merchant service owns the withdrawal and posts S29 (merchant SETTLED →
-- the owner's AVAILABLE). This table is the *owner's* side of the same
-- movement, keyed by the same id, for the one thing only this service does: the
-- feed. "Chai & Co → your wallet +500.00" — money that arrived in a wallet
-- with no line in its history is exactly what the activity feed exists to
-- prevent.
--
-- Money arriving, so not in `outbound_usd` (ADR-010): limits are on what
-- leaves a wallet. Paying it out to a bank afterwards is an ordinary wallet
-- payout, which is.

CREATE TABLE IF NOT EXISTS merchant_withdrawals (
  -- The merchant service's withdrawal id: one movement, one id, on both sides.
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL,
  merchant_id      uuid NOT NULL,
  merchant_name    text NOT NULL,
  asset            text NOT NULL,
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  entry_id         uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS merchant_withdrawals_user_idx ON merchant_withdrawals (user_id, created_at DESC);

-- And a receipt, like every other movement in the feed: the fifth widening of
-- this constraint, in the same change as the TypeScript union
-- (`receipts/__tests__/subject-kinds.int.spec.ts` compares the two).
ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_subject_kind_check;

ALTER TABLE receipts ADD CONSTRAINT receipts_subject_kind_check
  CHECK (subject_kind IN (
    'payment', 'transfer', 'link_payment', 'bill', 'topup', 'donation', 'remittance',
    'merchant_payment', 'merchant_refund', 'merchant_withdrawal', 'card'
  ));
