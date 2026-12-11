-- P6.2 — API keys for the merchant server API.
--
-- A key is two parts: a public **key id** (`ffk_test_…` / `ffk_live_…`) sent
-- with every request, and a **secret** (`ffs_…`) that signs it and is never
-- sent. The secret is shown once, at creation or rotation, and stored
-- encrypted — not hashed, because checking an HMAC needs the secret itself.

DO $$ BEGIN CREATE TYPE merchant.key_mode AS ENUM ('test','live'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.key_status AS ENUM ('active','revoked'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS merchant.api_keys (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id     uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  name            text NOT NULL,
  mode            merchant.key_mode NOT NULL,
  key_id          text NOT NULL,

  -- AES-256-GCM under MERCHANT_SECRET_KEY, IV and tag beside the ciphertext.
  secret_enc      text NOT NULL,
  secret_iv       text NOT NULL,
  secret_tag      text NOT NULL,
  -- Which key encrypted this row, so rotating MERCHANT_SECRET_KEY is possible
  -- (ADR-012's reasoning for the card vault, applied here).
  key_version     integer NOT NULL DEFAULT 1,
  secret_last4    text NOT NULL,

  permissions     text[] NOT NULL,
  ip_allowlist    text[] NOT NULL DEFAULT '{}',

  status          merchant.key_status NOT NULL DEFAULT 'active',
  -- Set on the *old* key when it is rotated with a grace period: it keeps
  -- working until then, so a deploy carrying the new secret is not a race.
  expires_at      timestamptz,
  rotated_to      uuid REFERENCES merchant.api_keys(id),

  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  last_used_at    timestamptz,
  last_used_ip    text,

  CONSTRAINT api_keys_name_len       CHECK (char_length(name) BETWEEN 1 AND 60),
  CONSTRAINT api_keys_key_id_shape   CHECK (key_id ~ '^ffk_(test|live)_[A-Za-z0-9]{24}$'),
  -- The prefix says what the key is; a live key id on a test row would let a
  -- test key be mistaken for one that moves money, in logs and in the portal.
  CONSTRAINT api_keys_key_id_mode    CHECK (key_id LIKE 'ffk_' || mode::text || '_%'),
  -- Never the secret in the clear: ciphertext is base64 and cannot start so.
  CONSTRAINT api_keys_secret_sealed  CHECK (secret_enc NOT LIKE 'ffs_%'),
  CONSTRAINT api_keys_last4          CHECK (secret_last4 ~ '^[A-Za-z0-9]{4}$'),
  CONSTRAINT api_keys_has_permission CHECK (cardinality(permissions) >= 1),
  CONSTRAINT api_keys_allowlist_cap  CHECK (cardinality(ip_allowlist) <= 20),
  CONSTRAINT api_keys_revoked        CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  -- A rotated key points at its successor and has a date to stop by.
  CONSTRAINT api_keys_rotation       CHECK (rotated_to IS NULL OR expires_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_id_uq ON merchant.api_keys (key_id);
CREATE INDEX IF NOT EXISTS api_keys_merchant_idx ON merchant.api_keys (merchant_id, status);

-- Signatures already seen, so a captured request cannot be replayed inside the
-- five-minute timestamp window. Keyed by a hash of the signature; rows older
-- than the window are useless and swept by the job.
CREATE TABLE IF NOT EXISTS merchant.api_request_signatures (
  signature_hash  text PRIMARY KEY,
  api_key_id      uuid NOT NULL,
  seen_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_request_signatures_seen_idx ON merchant.api_request_signatures (seen_at);
