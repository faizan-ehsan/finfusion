-- KYC tables in the identity schema (search_path = identity set by the runner).

DO $$ BEGIN
  CREATE TYPE kyc_status AS ENUM ('draft','pending','in_review','approved','rejected','more_info');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE kyc_type AS ENUM ('personal','business');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS kyc_cases (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL,
  type            kyc_type NOT NULL DEFAULT 'personal',
  status          kyc_status NOT NULL DEFAULT 'draft',
  target_tier     text NOT NULL DEFAULT 'tier1',
  liveness_passed boolean NOT NULL DEFAULT false,
  sanctions_hit   boolean NOT NULL DEFAULT false,
  risk_score      integer NOT NULL DEFAULT 0,
  reason          text,
  submitted_at    timestamptz,
  decided_at      timestamptz,
  decided_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kyc_cases_user_idx ON kyc_cases (user_id);
CREATE INDEX IF NOT EXISTS kyc_cases_status_idx ON kyc_cases (status);

CREATE TABLE IF NOT EXISTS kyc_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id     uuid NOT NULL REFERENCES kyc_cases(id) ON DELETE CASCADE,
  doc_type    text NOT NULL,
  storage_key text NOT NULL,
  extracted   jsonb,
  quality_ok  boolean NOT NULL DEFAULT true,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kyc_documents_case_idx ON kyc_documents (case_id);

CREATE TABLE IF NOT EXISTS kyc_decisions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id    uuid NOT NULL REFERENCES kyc_cases(id) ON DELETE CASCADE,
  decision   text NOT NULL,
  reason     text,
  reviewer   text,
  created_at timestamptz NOT NULL DEFAULT now()
);
