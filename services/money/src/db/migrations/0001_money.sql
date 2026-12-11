-- Money Core: append-only double-entry ledger, wallets, FX (search_path = money).

DO $$ BEGIN
  CREATE TYPE asset_type AS ENUM ('fiat','crypto');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE entry_status AS ENUM ('posted');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE wallet_status AS ENUM ('open','closed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE alert_direction AS ENUM ('above','below');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS assets (
  code       text PRIMARY KEY,
  name       text NOT NULL,
  type       asset_type NOT NULL,
  scale      integer NOT NULL CHECK (scale >= 0 AND scale <= 18),
  symbol     text NOT NULL,
  chain      text,
  enabled    boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS accounts (
  code       text PRIMARY KEY,
  type       text NOT NULL CHECK (type IN ('ASSET','LIABILITY','INCOME','EXPENSE','EQUITY')),
  owner_ref  text,
  asset      text NOT NULL REFERENCES assets(code),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS accounts_owner_idx ON accounts (owner_ref);

CREATE TABLE IF NOT EXISTS journal_entries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type            text NOT NULL,
  idempotency_key text NOT NULL,
  status          entry_status NOT NULL DEFAULT 'posted',
  metadata        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS journal_idem_uq ON journal_entries (idempotency_key);
CREATE INDEX IF NOT EXISTS journal_type_idx ON journal_entries (type);
CREATE INDEX IF NOT EXISTS journal_created_idx ON journal_entries (created_at);

CREATE TABLE IF NOT EXISTS postings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id     uuid NOT NULL REFERENCES journal_entries(id),
  account_code text NOT NULL REFERENCES accounts(code),
  asset        text NOT NULL REFERENCES assets(code),
  direction    text NOT NULL CHECK (direction IN ('DR','CR')),
  amount_minor numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS postings_account_idx ON postings (account_code);
CREATE INDEX IF NOT EXISTS postings_entry_idx ON postings (entry_id);
CREATE INDEX IF NOT EXISTS postings_asset_idx ON postings (asset);

-- Append-only guard: journal entries and postings can never be updated or deleted.
CREATE OR REPLACE FUNCTION money.forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only: % on % is forbidden', TG_OP, TG_TABLE_NAME;
END; $$ LANGUAGE plpgsql;

DO $$ BEGIN
  CREATE TRIGGER postings_append_only
    BEFORE UPDATE OR DELETE ON postings
    FOR EACH ROW EXECUTE FUNCTION money.forbid_mutation();
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TRIGGER journal_append_only
    BEFORE UPDATE OR DELETE ON journal_entries
    FOR EACH ROW EXECUTE FUNCTION money.forbid_mutation();
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS wallets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  asset      text NOT NULL REFERENCES assets(code),
  status     wallet_status NOT NULL DEFAULT 'open',
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wallets_user_asset_uq ON wallets (user_id, asset);
CREATE INDEX IF NOT EXISTS wallets_user_idx ON wallets (user_id);

CREATE TABLE IF NOT EXISTS fx_quotes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  from_asset        text NOT NULL,
  to_asset          text NOT NULL,
  from_amount_minor numeric(38,0) NOT NULL,
  to_amount_minor   numeric(38,0) NOT NULL,
  fee_minor         numeric(38,0) NOT NULL,
  rate              text NOT NULL,
  spread_bps        integer NOT NULL,
  used              boolean NOT NULL DEFAULT false,
  expires_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fx_quotes_user_idx ON fx_quotes (user_id);

CREATE TABLE IF NOT EXISTS fx_alerts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL,
  from_asset     text NOT NULL,
  to_asset       text NOT NULL,
  direction      alert_direction NOT NULL,
  threshold_rate text NOT NULL,
  active         boolean NOT NULL DEFAULT true,
  last_fired_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fx_alerts_user_idx ON fx_alerts (user_id);

CREATE TABLE IF NOT EXISTS fx_auto_rules (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL,
  from_asset     text NOT NULL,
  to_asset       text NOT NULL,
  direction      alert_direction NOT NULL,
  threshold_rate text NOT NULL,
  amount_minor   numeric(38,0) NOT NULL,
  enabled        boolean NOT NULL DEFAULT true,
  last_run_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fx_rules_user_idx ON fx_auto_rules (user_id);

CREATE TABLE IF NOT EXISTS outbox (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
