-- The biller's name, as it was when the user paid.
--
-- The catalogue lives in `BillerGateway` as code, so a bill row could name its
-- biller by looking the id up at read time. That is wrong for the same reason
-- `transfers.beneficiary_title` is snapshotted rather than re-fetched: the whole
-- point of showing a name before money moves is that the user saw *that* name
-- and approved it. If the catalogue is edited, or a biller retired, the record
-- of what was approved must not silently change with it.
--
-- It is also what lets the activity feed and the PDF receipt name the payee in
-- SQL, without either of them having to reach into the gateway's code.
ALTER TABLE bills ADD COLUMN IF NOT EXISTS biller_name text;

-- Backfilled to the id rather than left NULL: rows written between 0008 and
-- this migration are dev-only, and an id reads better than a blank payee on a
-- receipt. New rows always carry the real name.
UPDATE bills SET biller_name = biller_id WHERE biller_name IS NULL;
