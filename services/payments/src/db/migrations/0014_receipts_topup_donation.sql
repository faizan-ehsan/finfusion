-- Top-ups and donations can have receipts.
--
-- Screen 41 asks for a donation receipt in as many words ("browse causes,
-- donate, receipt"), and it is the receipt in this system with a use outside
-- the app: people keep donation receipts. A top-up gets one too, because the
-- payer is frequently not the person holding the phone and "I paid for your
-- recharge" is a claim worth being able to evidence.
--
-- Vouchers deliberately get none. A receipt would have to either omit the code,
-- making it useless, or contain it, turning a PDF sitting in a downloads folder
-- into a bearer instrument. The masked code in the app is the record.
--
-- 0011 widened this same constraint for bills and recorded why the database is
-- the right place for the list: it is the copy that is actually checked.

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_subject_kind_check;

ALTER TABLE receipts ADD CONSTRAINT receipts_subject_kind_check
  CHECK (subject_kind IN ('payment', 'transfer', 'link_payment', 'bill', 'topup', 'donation'));
