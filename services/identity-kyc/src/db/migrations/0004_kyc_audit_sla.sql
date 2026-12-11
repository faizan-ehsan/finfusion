-- Phase 0–7 audit. Runs with search_path = identity.

-- 1. A reviewer's decision is a record, not a draft (M01 §1 "audit log on all
--    KYC decisions"). kyc_decisions was already written once per decision; the
--    database now refuses to rewrite one. (Deletes are left to the case's own
--    cascade — no code deletes a case, and blocking the cascade would only turn
--    a data-retention decision into a trigger error.)
CREATE OR REPLACE FUNCTION kyc_decisions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'identity.kyc_decisions is append-only';
END $$;

DROP TRIGGER IF EXISTS kyc_decisions_no_update ON kyc_decisions;
CREATE TRIGGER kyc_decisions_no_update
  BEFORE UPDATE ON kyc_decisions
  FOR EACH ROW EXECUTE FUNCTION kyc_decisions_append_only();

-- 2. Review deadlines (M01 §4 "KYC SLA reminders", admin #9 "SLA aging"). The
--    reminder job marks the case once it has told the reviewers it is late.
ALTER TABLE kyc_cases ADD COLUMN IF NOT EXISTS sla_reminded_at timestamptz;
CREATE INDEX IF NOT EXISTS kyc_cases_review_age_idx ON kyc_cases (submitted_at) WHERE status = 'in_review';
