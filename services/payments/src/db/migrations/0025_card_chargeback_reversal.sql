-- P6.8 — a chargeback reversed (S30) is a card money movement too.
--
-- When a FinFusion merchant wins the dispute behind a cardholder's chargeback,
-- card-issuing takes the money the chargeback returned back out of the
-- cardholder's wallet. It is money leaving the wallet, so the feed must list it
-- — the reason this projection exists at all.

ALTER TABLE card_activity DROP CONSTRAINT IF EXISTS card_activity_kind;
ALTER TABLE card_activity ADD CONSTRAINT card_activity_kind
  CHECK (kind IN ('capture', 'refund', 'chargeback', 'chargeback_reversal'));
