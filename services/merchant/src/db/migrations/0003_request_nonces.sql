-- P6.2 — replay protection is keyed on a per-request nonce, not the signature.
--
-- 0002 remembered signatures. Two identical, legitimate requests in the same
-- second (a poll, a client retry) sign identically, so the second was refused
-- as a replay; the live walk found it. Requests now carry `X-FF-Nonce`, which
-- is part of the signed string, and the server remembers nonces per key.
--
-- A rename rather than an edit to 0002: the migration runner tracks files by
-- name, so changing an applied file would leave the database and the file
-- describing different tables with nothing to say so.

DO $$ BEGIN
  ALTER TABLE merchant.api_request_signatures RENAME TO api_request_nonces;
EXCEPTION WHEN undefined_table THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE merchant.api_request_nonces RENAME COLUMN signature_hash TO nonce_hash;
EXCEPTION WHEN undefined_column THEN NULL; END $$;

ALTER INDEX IF EXISTS merchant.api_request_signatures_seen_idx RENAME TO api_request_nonces_seen_idx;

-- Rows written under the old scheme are signature hashes, useless as nonces.
DELETE FROM merchant.api_request_nonces;
