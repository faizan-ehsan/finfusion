-- An international transfer can have a receipt.
--
-- The third time this constraint has been widened (0011 for bills, 0014 for
-- top-ups and donations), and the third time the TypeScript union in
-- `ReceiptsService.request()` was changed without it. The service compiled, the
-- whole payments suite passed, and the first delivered remittance failed on
-- `receipts_subject_kind_check` in the live walk — while the outbox relay
-- retried the same doomed insert every few seconds.
--
-- That is the constraint doing its job. It is also a pattern: the list of
-- allowed kinds lives in two places and only one of them is checked at 3am, so
-- `receipts/__tests__/subject-kinds.int.spec.ts` now compares the two and fails
-- if they drift. A fourth occurrence should be caught by the suite rather than
-- by a person running a script.
--
-- Of all the receipts here this is the one most likely to be *asked for* rather
-- than merely kept: a cash-pickup counter or a receiving bank querying an
-- incoming credit wants a document, and the sender is the only one who can
-- produce it.

ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_subject_kind_check;

ALTER TABLE receipts ADD CONSTRAINT receipts_subject_kind_check
  CHECK (subject_kind IN (
    'payment', 'transfer', 'link_payment', 'bill', 'topup', 'donation', 'remittance'
  ));
