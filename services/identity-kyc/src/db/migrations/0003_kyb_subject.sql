-- M06 — a business case verifies a *merchant*, not the person who opened it.
--
-- Until now a `business` case was a user's application for the `business` tier:
-- approving it raised that user's own limits. A merchant (M06) is a different
-- thing. One person can own two businesses, each needs its own verification, and
-- approving a shop must not quietly raise its owner's personal wallet limits —
-- the business was verified, not the person's source of funds.
--
-- So a case can name its subject. `subject_ref` is the merchant id (owned by the
-- merchant service; no foreign key across schemas, by the platform's rule), and
-- `subject_name` is the business name, so the admin KYB queue can say whose
-- case it is instead of showing a user id.

ALTER TABLE identity.kyc_cases
  ADD COLUMN IF NOT EXISTS subject_ref  uuid,
  ADD COLUMN IF NOT EXISTS subject_name text;

-- Only a business case has a subject; a personal case is about its user.
DO $$ BEGIN
  ALTER TABLE identity.kyc_cases
    ADD CONSTRAINT kyc_cases_subject_is_business
    CHECK (subject_ref IS NULL OR type = 'business');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A name travels with a subject, never alone.
DO $$ BEGIN
  ALTER TABLE identity.kyc_cases
    ADD CONSTRAINT kyc_cases_subject_named
    CHECK ((subject_ref IS NULL) = (subject_name IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- At most one *open* case per merchant. Two open cases for one business is two
-- reviewers deciding the same thing differently; a rejected or approved case is
-- history and does not block a new one.
CREATE UNIQUE INDEX IF NOT EXISTS kyc_cases_one_open_per_subject
  ON identity.kyc_cases (subject_ref)
  WHERE subject_ref IS NOT NULL AND status IN ('draft', 'pending', 'in_review', 'more_info');
