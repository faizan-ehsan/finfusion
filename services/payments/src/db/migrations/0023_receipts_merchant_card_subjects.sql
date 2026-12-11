-- Merchant payments, their refunds and card movements can have a receipt.
--
-- The fourth widening of this constraint (0011, 0014, 0016), and the first
-- made in the same change as the TypeScript union rather than after a live
-- walk found the gap — `receipts/__tests__/subject-kinds.int.spec.ts` compares
-- the two and would have failed the suite otherwise.
--
-- A purchase receipt is the document a shop's support desk asks for, and a
-- card purchase is the most common movement there is; neither had one.

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_subject_kind_check;

ALTER TABLE receipts ADD CONSTRAINT receipts_subject_kind_check
  CHECK (subject_kind IN (
    'payment', 'transfer', 'link_payment', 'bill', 'topup', 'donation', 'remittance',
    'merchant_payment', 'merchant_refund', 'card'
  ));
