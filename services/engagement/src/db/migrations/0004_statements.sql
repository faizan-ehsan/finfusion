-- M07 (P7.4) — statements: the monthly e-statement per wallet, the tax-year
-- summary, and the proof-of-funds letter. Every figure is read from the
-- ledger when the document is made (`/internal/ledger/statement` and
-- `/wallet-summary`); this table records what was made, its headline numbers,
-- and where the PDF is. A month or year generated again replaces its document:
-- the current month grows until it ends.

CREATE TABLE IF NOT EXISTS engagement.statements (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL,
  kind               text NOT NULL,
  asset              text NOT NULL,
  -- 'YYYY-MM' for a month, 'FY2026-27' for a tax year, the date for a letter.
  period             text NOT NULL,
  period_start       timestamptz NOT NULL,
  period_end         timestamptz NOT NULL,
  opening_minor      numeric(38,0) NOT NULL DEFAULT 0,
  closing_minor      numeric(38,0) NOT NULL DEFAULT 0,
  credits_minor      numeric(38,0) NOT NULL DEFAULT 0,
  debits_minor       numeric(38,0) NOT NULL DEFAULT 0,
  line_count         integer NOT NULL DEFAULT 0,
  -- Proof of funds: what it is for, who it is addressed to, and the code that verifies it.
  purpose            text,
  addressee          text,
  verification_code  text UNIQUE,
  file_key           text NOT NULL,
  file_name          text NOT NULL,
  size_bytes         integer NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT statements_kind   CHECK (kind IN ('monthly','tax_summary','proof_of_funds')),
  CONSTRAINT statements_asset  CHECK (asset ~ '^[A-Z0-9]{2,10}$'),
  CONSTRAINT statements_period CHECK (period_end > period_start),
  CONSTRAINT statements_pof    CHECK ((kind = 'proof_of_funds') = (verification_code IS NOT NULL))
);
-- One document per month or tax year per wallet; letters are kept one by one.
CREATE UNIQUE INDEX IF NOT EXISTS statements_period_uq ON engagement.statements (user_id, kind, asset, period)
  WHERE kind IN ('monthly','tax_summary');
CREATE INDEX IF NOT EXISTS statements_user_idx ON engagement.statements (user_id, created_at DESC);
