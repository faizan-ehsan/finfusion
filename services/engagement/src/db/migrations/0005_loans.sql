-- M07 (P7.5) — the nano-loan and the credit score v0 (ADR-018, ADR-019 §2, §4).
--
-- Rs 1,000–25,000 by score; 30 (sandbox) days; two installments, on day 15 and
-- day 30; a 5% flat charge; Rs 100 late fee on an installment once it is
-- overdue; default and write-off 30 days after the due date; no new loan while
-- one is open or in default. Money moves by S39–S42 only.

-- Every score computed, with the numbers it was computed from (ADR-018 §1).
CREATE TABLE IF NOT EXISTS engagement.credit_scores (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  score        integer NOT NULL,
  band         text NOT NULL,
  limit_minor  numeric(38,0) NOT NULL,
  features     jsonb NOT NULL,
  factors      jsonb NOT NULL,
  version      text NOT NULL,
  computed_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credit_scores_range CHECK (score BETWEEN 300 AND 850),
  CONSTRAINT credit_scores_band  CHECK (band IN ('ineligible','A','B','C','D','E'))
);
CREATE INDEX IF NOT EXISTS credit_scores_user_idx ON engagement.credit_scores (user_id, computed_at DESC);

CREATE TABLE IF NOT EXISTS engagement.loans (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid NOT NULL,
  -- pending → active → (overdue →) repaid; overdue → defaulted → recovered; failed if the ledger refused.
  status                  text NOT NULL DEFAULT 'pending',
  principal_minor         numeric(38,0) NOT NULL,
  charge_minor            numeric(38,0) NOT NULL,
  -- What is still owed: principal (the receivable, or after default the loss),
  -- the charge, and late fees, each paid down by repayments.
  principal_due_minor     numeric(38,0) NOT NULL,
  charge_due_minor        numeric(38,0) NOT NULL,
  late_fee_due_minor      numeric(38,0) NOT NULL DEFAULT 0,
  written_off_minor       numeric(38,0) NOT NULL DEFAULT 0,
  score_id                uuid REFERENCES engagement.credit_scores(id),
  score                   integer,
  band                    text,
  day_length_seconds      integer NOT NULL,
  disbursed_at            timestamptz,
  due_at                  timestamptz NOT NULL,
  default_at              timestamptz NOT NULL,
  closed_at               timestamptz,
  defaulted_at            timestamptz,
  entry_id                uuid,
  writeoff_entry_id       uuid,
  failure_code            text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loans_status    CHECK (status IN ('pending','active','overdue','repaid','defaulted','recovered','failed')),
  CONSTRAINT loans_principal CHECK (principal_minor > 0 AND charge_minor >= 0),
  CONSTRAINT loans_dues      CHECK (principal_due_minor >= 0 AND charge_due_minor >= 0 AND late_fee_due_minor >= 0
                                    AND principal_due_minor <= principal_minor AND charge_due_minor <= charge_minor),
  CONSTRAINT loans_written   CHECK (written_off_minor >= 0 AND written_off_minor <= principal_minor),
  CONSTRAINT loans_dates     CHECK (default_at > due_at),
  CONSTRAINT loans_posted    CHECK (status IN ('pending','failed') OR (entry_id IS NOT NULL AND disbursed_at IS NOT NULL))
);
-- ADR-019 §2: no new loan until the last is repaid — one open (or defaulted) loan per person, held by the database.
CREATE UNIQUE INDEX IF NOT EXISTS loans_one_open_uq ON engagement.loans (user_id)
  WHERE status IN ('pending','active','overdue','defaulted');
CREATE INDEX IF NOT EXISTS loans_status_due_idx ON engagement.loans (status, due_at);
CREATE INDEX IF NOT EXISTS loans_user_idx ON engagement.loans (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS engagement.loan_installments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id          uuid NOT NULL REFERENCES engagement.loans(id) ON DELETE CASCADE,
  seq              integer NOT NULL,
  due_at           timestamptz NOT NULL,
  principal_minor  numeric(38,0) NOT NULL,
  charge_minor     numeric(38,0) NOT NULL,
  late_fee_minor   numeric(38,0) NOT NULL DEFAULT 0,
  -- due → (overdue →) paid; written_off at default.
  status           text NOT NULL DEFAULT 'due',
  paid_late        boolean NOT NULL DEFAULT false,
  paid_at          timestamptz,
  CONSTRAINT loan_installments_seq    UNIQUE (loan_id, seq),
  CONSTRAINT loan_installments_status CHECK (status IN ('due','overdue','paid','written_off')),
  CONSTRAINT loan_installments_parts  CHECK (principal_minor > 0 AND charge_minor >= 0 AND late_fee_minor >= 0)
);
CREATE INDEX IF NOT EXISTS loan_installments_due_idx ON engagement.loan_installments (due_at) WHERE status = 'due';

CREATE TABLE IF NOT EXISTS engagement.loan_repayments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id           uuid NOT NULL REFERENCES engagement.loans(id),
  user_id           uuid NOT NULL,
  -- Which installments this pays (one, or all that remain).
  installment_seqs  integer[] NOT NULL,
  principal_minor   numeric(38,0) NOT NULL,
  charge_minor      numeric(38,0) NOT NULL,
  late_fee_minor    numeric(38,0) NOT NULL,
  -- S42: principal back to the loss account, because the loan had been written off.
  after_write_off   boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'pending',
  entry_id          uuid,
  failure_code      text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  CONSTRAINT loan_repayments_status CHECK (status IN ('pending','posted','failed')),
  CONSTRAINT loan_repayments_total  CHECK (principal_minor + charge_minor + late_fee_minor > 0),
  CONSTRAINT loan_repayments_posted CHECK (status <> 'posted' OR (entry_id IS NOT NULL AND completed_at IS NOT NULL))
);
-- One repayment in flight per loan: two at once cannot both pay the same installment.
CREATE UNIQUE INDEX IF NOT EXISTS loan_repayments_one_pending_uq ON engagement.loan_repayments (loan_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS loan_repayments_loan_idx ON engagement.loan_repayments (loan_id, created_at);
