-- A bill payment can have a receipt.
--
-- `receipts.subject_kind` was constrained to the three movements M03 knew
-- about. Widening the TypeScript union in `ReceiptsService.request()` was not
-- enough — and that is the constraint working exactly as intended: the first
-- bill.paid event to reach the relay failed loudly on
-- `receipts_subject_kind_check` rather than quietly writing a row nothing could
-- render. A list of allowed values in one place is worth more than the same
-- list in a type, because only one of them is checked at 3am.
--
-- P04 §Backend names the flow "fetch -> details -> pay -> PDF receipt ->
-- history". This is the step that makes the third arrow real.

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_subject_kind_check;

ALTER TABLE receipts ADD CONSTRAINT receipts_subject_kind_check
  CHECK (subject_kind IN ('payment', 'transfer', 'link_payment', 'bill'));
