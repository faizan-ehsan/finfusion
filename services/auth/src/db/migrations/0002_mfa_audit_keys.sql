-- Phase 0–7 audit: what M01 asked of the auth service and it did not have.
-- Runs with search_path = identity (set by the migration runner).

-- 1. Two-factor sign-in. A password alone used to start a session even when
--    the account had TOTP switched on, so enabling 2FA protected step-up and
--    nothing else. A login that needs a second factor now gets one of these
--    instead of a session; the token itself is never stored, only its keyed hash.
CREATE TABLE IF NOT EXISTS mfa_challenges (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash          text NOT NULL,
  device_fingerprint  text,
  ip                  text,
  user_agent          text,
  attempts            integer NOT NULL DEFAULT 0,
  consumed            boolean NOT NULL DEFAULT false,
  expires_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS mfa_challenges_hash_uq ON mfa_challenges (token_hash);
CREATE INDEX IF NOT EXISTS mfa_challenges_user_idx ON mfa_challenges (user_id);

-- 2. Recovery codes (M01 §2 "recovery codes screen"): ten one-time codes made
--    when TOTP is switched on, for the day the phone is lost. Keyed hashes only.
CREATE TABLE IF NOT EXISTS recovery_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   text NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS recovery_codes_hash_uq ON recovery_codes (code_hash);
CREATE INDEX IF NOT EXISTS recovery_codes_user_idx ON recovery_codes (user_id);

-- 3. The security audit trail (M01 §1 "audit log on all auth + KYC
--    decisions"). No foreign key to users on purpose: the record of what
--    happened to an account must outlive the account. Append-only, enforced
--    here rather than trusted to the service.
CREATE TABLE IF NOT EXISTS audit_events (
  id          bigserial PRIMARY KEY,
  user_id     uuid,
  action      text NOT NULL,
  outcome     text NOT NULL CHECK (outcome IN ('success', 'failure')),
  ip          text,
  user_agent  text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_events_user_idx ON audit_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_action_idx ON audit_events (action, created_at DESC);

CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'identity.audit_events is append-only';
END $$;

DROP TRIGGER IF EXISTS audit_events_no_change ON audit_events;
CREATE TRIGGER audit_events_no_change
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

-- 4. Signing keys (M01 §4 "JWKS endpoint, key rotation job"). The key from the
--    environment becomes the first row; the rotation job adds the next one and
--    keeps the old one in the JWKS until every token it signed has expired.
--    Private keys are AES-256-GCM encrypted with the field key.
CREATE TABLE IF NOT EXISTS signing_keys (
  kid              text PRIMARY KEY,
  private_key_enc  text NOT NULL,
  public_key_pem   text NOT NULL,
  status           text NOT NULL CHECK (status IN ('active', 'retiring', 'retired')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  rotated_at       timestamptz,
  retired_at       timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS signing_keys_one_active ON signing_keys (status) WHERE status = 'active';
