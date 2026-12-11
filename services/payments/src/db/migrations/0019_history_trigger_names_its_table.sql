-- The append-only trigger now names the table it actually guarded.
--
-- `reject_history_mutation()` is shared by every append-only history table in
-- this schema — `payment_status_history` (0001), transfer and bill histories,
-- `remittance_events` (0015) and `payout_item_events` (0018) — but its message
-- hard-coded the first one:
--
--   RAISE EXCEPTION 'payment_status_history is append-only (attempted %)'
--
-- So a DELETE against `payout_item_events` reported a violation on
-- `payment_status_history`, a table the statement had never mentioned. Found in
-- P4.7's audit when a test cleanup cascaded into the payout history and spent
-- several minutes being diagnosed as the wrong thing entirely.
--
-- `TG_TABLE_NAME` is what the trigger already knows. Using it costs nothing and
-- makes the next person's search land on the right file.

CREATE OR REPLACE FUNCTION payments.reject_history_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '%.% is append-only (attempted %)',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;
