-- P6.4 — webhooks: endpoints, deliveries, attempts, and the event log's
-- dispatch cursor.
--
-- ## The shape, in one paragraph
--
-- An acquiring change writes a row to `merchant_events` in its own transaction
-- (P6.3). The webhook job fans each new event out to every enabled endpoint of
-- the same merchant and mode that subscribes to its type — one `webhook_deliveries`
-- row per (endpoint, event) — and marks the event dispatched. The dispatcher then
-- claims due deliveries, POSTs the signed event, and records every try in
-- `webhook_attempts`. A failure is retried on a schedule; after the last try the
-- delivery is dead-lettered (`dead`), the team is told, and it waits for a person
-- to resend it. Nothing here moves money, so nothing here touches the ledger.
--
-- ## Why the delivery row and not the event carries the state
--
-- One event goes to several endpoints, and each succeeds or fails on its own: the
-- merchant's ERP can be down while their analytics endpoint is fine. Per-endpoint
-- state is the only state that can say so.

DO $$ BEGIN CREATE TYPE merchant.webhook_endpoint_status AS ENUM ('enabled','disabled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.webhook_delivery_status AS ENUM ('pending','succeeded','dead','canceled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.webhook_delivery_kind AS ENUM ('event','replay','test'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --- Endpoints -----------------------------------------------------------------
--
-- The signing secret is sealed (AES-256-GCM, `crypto/secrets.ts`), not hashed:
-- signing needs the secret itself. During a rotation the previous secret is kept
-- until `prev_secret_expires_at`, and deliveries carry a signature from each, so
-- a merchant can deploy the new secret without dropping an event.
CREATE TABLE IF NOT EXISTS merchant.webhook_endpoints (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id             uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                    merchant.key_mode NOT NULL,
  url                     text NOT NULL,
  description             text,
  events                  text[] NOT NULL,
  status                  merchant.webhook_endpoint_status NOT NULL DEFAULT 'enabled',
  secret_ciphertext       text NOT NULL,
  secret_iv               text NOT NULL,
  secret_tag              text NOT NULL,
  secret_hint             text NOT NULL,
  prev_secret_ciphertext  text,
  prev_secret_iv          text,
  prev_secret_tag         text,
  prev_secret_expires_at  timestamptz,
  consecutive_failures    integer NOT NULL DEFAULT 0,
  last_success_at         timestamptz,
  last_failure_at         timestamptz,
  disabled_at             timestamptz,
  created_by              uuid NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT webhook_url_len        CHECK (char_length(url) BETWEEN 10 AND 2048),
  CONSTRAINT webhook_url_scheme     CHECK (url ~ '^https?://'),
  CONSTRAINT webhook_description    CHECK (description IS NULL OR char_length(description) <= 200),
  CONSTRAINT webhook_events_present CHECK (cardinality(events) BETWEEN 1 AND 64),
  CONSTRAINT webhook_prev_secret    CHECK ((prev_secret_ciphertext IS NULL) = (prev_secret_expires_at IS NULL)),
  CONSTRAINT webhook_failures       CHECK (consecutive_failures >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_endpoints_url_uq ON merchant.webhook_endpoints (merchant_id, mode, url);
CREATE INDEX IF NOT EXISTS webhook_endpoints_fanout_idx ON merchant.webhook_endpoints (merchant_id, mode) WHERE status = 'enabled';

-- --- Deliveries ------------------------------------------------------------------
--
-- `kind = 'event'` rows are made by the fan-out, at most one per (endpoint,
-- event) — the unique index is what makes a fan-out that runs twice harmless.
-- A resend is a new row (`replay`, `replay_of` pointing at the one it repeats),
-- so the log keeps every send rather than overwriting the failed one. A test
-- ping has no event row; its body is built from the endpoint.
CREATE TABLE IF NOT EXISTS merchant.webhook_deliveries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  endpoint_id       uuid NOT NULL REFERENCES merchant.webhook_endpoints(id) ON DELETE CASCADE,
  event_id          uuid REFERENCES merchant.merchant_events(id) ON DELETE CASCADE,
  event_type        text NOT NULL,
  mode              merchant.key_mode NOT NULL,
  kind              merchant.webhook_delivery_kind NOT NULL DEFAULT 'event',
  status            merchant.webhook_delivery_status NOT NULL DEFAULT 'pending',
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz,
  last_attempt_at   timestamptz,
  last_status_code  integer,
  last_error        text,
  last_latency_ms   integer,
  delivered_at      timestamptz,
  replay_of         uuid REFERENCES merchant.webhook_deliveries(id) ON DELETE SET NULL,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT delivery_event_present  CHECK ((kind = 'test') = (event_id IS NULL)),
  CONSTRAINT delivery_attempts       CHECK (attempts >= 0),
  CONSTRAINT delivery_pending_due    CHECK (status <> 'pending' OR next_attempt_at IS NOT NULL),
  CONSTRAINT delivery_done_when      CHECK ((status = 'succeeded') = (delivered_at IS NOT NULL)),
  CONSTRAINT delivery_error_len      CHECK (last_error IS NULL OR char_length(last_error) <= 500)
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_event_uq ON merchant.webhook_deliveries (endpoint_id, event_id) WHERE kind = 'event';
CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx ON merchant.webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint_idx ON merchant.webhook_deliveries (endpoint_id, created_at DESC);
CREATE INDEX IF NOT EXISTS webhook_deliveries_event_idx ON merchant.webhook_deliveries (event_id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_merchant_idx ON merchant.webhook_deliveries (merchant_id, status, created_at DESC);

-- --- Attempts --------------------------------------------------------------------
--
-- One row per HTTP try, so the log can show the third attempt's 503 as well as
-- the fourth's 200. The response body is kept to its first kilobyte: enough to
-- read an error page's title, not enough to make this table a copy of the
-- merchant's server.
CREATE TABLE IF NOT EXISTS merchant.webhook_attempts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id   uuid NOT NULL REFERENCES merchant.webhook_deliveries(id) ON DELETE CASCADE,
  attempt       integer NOT NULL,
  started_at    timestamptz NOT NULL,
  latency_ms    integer NOT NULL,
  status_code   integer,
  error         text,
  response_body text,

  CONSTRAINT attempt_number   CHECK (attempt >= 1),
  CONSTRAINT attempt_latency  CHECK (latency_ms >= 0),
  CONSTRAINT attempt_outcome  CHECK (status_code IS NOT NULL OR error IS NOT NULL),
  CONSTRAINT attempt_body_len CHECK (response_body IS NULL OR char_length(response_body) <= 1024),
  CONSTRAINT attempt_error_len CHECK (error IS NULL OR char_length(error) <= 500)
);
CREATE UNIQUE INDEX IF NOT EXISTS webhook_attempts_uq ON merchant.webhook_attempts (delivery_id, attempt);

-- --- The event log's dispatch cursor --------------------------------------------
--
-- Null until the fan-out has made this event's deliveries. Events already in the
-- log when this migration runs predate every endpoint, so they are marked
-- dispatched rather than fanned out to endpoints created after them.
ALTER TABLE merchant.merchant_events ADD COLUMN IF NOT EXISTS dispatched_at timestamptz;
UPDATE merchant.merchant_events SET dispatched_at = created_at WHERE dispatched_at IS NULL;
CREATE INDEX IF NOT EXISTS events_undispatched_idx ON merchant.merchant_events (created_at) WHERE dispatched_at IS NULL;
