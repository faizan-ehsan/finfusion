-- Auth/identity schema. Runs with search_path = identity (set by the migration runner).
-- gen_random_uuid() is provided by the pgcrypto extension (created in infra init).

DO $$ BEGIN
  CREATE TYPE user_status AS ENUM ('active', 'locked', 'pending_deletion');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE user_tier AS ENUM ('tier0', 'tier1', 'tier2', 'business');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE otp_channel AS ENUM ('email', 'sms');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE otp_purpose AS ENUM ('signup_verify', 'login_2fa', 'password_reset', 'step_up');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email               text,
  phone               text,
  tag                 text,
  status              user_status NOT NULL DEFAULT 'pending_deletion',
  tier                user_tier   NOT NULL DEFAULT 'tier0',
  email_verified      boolean NOT NULL DEFAULT false,
  phone_verified      boolean NOT NULL DEFAULT false,
  mfa_enabled         boolean NOT NULL DEFAULT false,
  anti_phishing_code  text,
  failed_login_count  integer NOT NULL DEFAULT 0,
  locked_until        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (email);
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_uq ON users (phone);
CREATE UNIQUE INDEX IF NOT EXISTS users_tag_uq   ON users (tag);

CREATE TABLE IF NOT EXISTS credentials (
  user_id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  algo          text NOT NULL DEFAULT 'argon2id',
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fingerprint   text NOT NULL,
  name          text,
  trusted       boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS devices_user_idx ON devices (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS devices_user_fp_uq ON devices (user_id, fingerprint);

CREATE TABLE IF NOT EXISTS refresh_families (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked        boolean NOT NULL DEFAULT false,
  revoked_reason text
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id      uuid NOT NULL REFERENCES refresh_families(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash     text NOT NULL,
  device_id      uuid REFERENCES devices(id) ON DELETE SET NULL,
  used           boolean NOT NULL DEFAULT false,
  replaced_by_id uuid,
  expires_at     timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS refresh_tokens_hash_uq ON refresh_tokens (token_hash);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id);

CREATE TABLE IF NOT EXISTS sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id    uuid REFERENCES refresh_families(id) ON DELETE SET NULL,
  device_id    uuid REFERENCES devices(id) ON DELETE SET NULL,
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked      boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  destination text NOT NULL,
  channel     otp_channel NOT NULL,
  purpose     otp_purpose NOT NULL,
  code_hash   text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  consumed    boolean NOT NULL DEFAULT false,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS otp_dest_idx ON otp_challenges (destination, purpose);

CREATE TABLE IF NOT EXISTS totp_secrets (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc text NOT NULL,
  confirmed  boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webauthn_credentials (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id text NOT NULL,
  public_key    text NOT NULL,
  counter       integer NOT NULL DEFAULT 0,
  transports    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS webauthn_cred_uq ON webauthn_credentials (credential_id);
CREATE INDEX IF NOT EXISTS webauthn_user_idx ON webauthn_credentials (user_id);
