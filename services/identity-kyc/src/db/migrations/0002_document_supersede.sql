-- A failed document used to poison its case forever.
--
-- `addDocument` inserts, `startCase` returns the existing draft case, and
-- `submit` refuses if *any* document on the case failed its quality check — so
-- a user whose first upload came back blurry could re-upload as many times as
-- they liked and never get past submit. The error message told them to
-- "re-upload"; the code made that impossible.
--
-- Superseding rather than deleting: a KYC audit trail has to show what was
-- submitted and when, including the attempts that were rejected.

ALTER TABLE identity.kyc_documents
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

-- Submit only ever looks at current documents, so index that path.
CREATE INDEX IF NOT EXISTS kyc_documents_current_idx
  ON identity.kyc_documents (case_id, doc_type)
  WHERE superseded_at IS NULL;
