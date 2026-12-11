-- M07 (P7.1) — the agent network: who the agents are, the papers they sent, the
-- money operations they make, and the service's outbox and audit trail.
--
-- The constraints are the point, as in every service since card-issuing: each
-- is a rule that would otherwise live only in a method.

CREATE SCHEMA IF NOT EXISTS engagement;

-- --- Agents ------------------------------------------------------------------

-- One agent per person. `kind` is what the platform approved them as; a
-- super-agent runs a network of sub-agents (`parent_agent_id`).
--
-- Status: `invited` (a super-agent asked them; they have not filled anything
-- in), `draft` (filling in), `pending` (submitted, waiting for a reviewer),
-- `approved`, `rejected`, `suspended`.
CREATE TABLE IF NOT EXISTS engagement.agents (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id          uuid NOT NULL,
  -- What a customer reads off the shop's sign or QR: `FA` and six digits.
  agent_code             text NOT NULL,
  business_name          text,
  shop_address           text,
  city                   text,
  phone                  text,
  requested_kind         text NOT NULL DEFAULT 'agent',
  kind                   text,
  parent_agent_id        uuid REFERENCES engagement.agents(id),
  invited_by_user_id     uuid,
  status                 text NOT NULL DEFAULT 'draft',
  agreement_accepted_at  timestamptz,
  submitted_at           timestamptz,
  decided_at             timestamptz,
  decided_by             uuid,
  decision_note          text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT agents_owner_uq      UNIQUE (owner_user_id),
  CONSTRAINT agents_code_uq       UNIQUE (agent_code),
  CONSTRAINT agents_code_shape    CHECK (agent_code ~ '^FA[0-9]{6}$'),
  CONSTRAINT agents_status        CHECK (status IN ('invited','draft','pending','approved','rejected','suspended')),
  CONSTRAINT agents_requested     CHECK (requested_kind IN ('agent','super_agent')),
  CONSTRAINT agents_kind          CHECK (kind IS NULL OR kind IN ('agent','super_agent')),
  -- Approved (or suspended after approval) means a kind was decided.
  CONSTRAINT agents_kind_decided  CHECK (status NOT IN ('approved','suspended') OR kind IS NOT NULL),
  -- A submitted application has its details and the agreement.
  CONSTRAINT agents_submitted     CHECK (
    status IN ('invited','draft')
    OR (business_name IS NOT NULL AND shop_address IS NOT NULL AND city IS NOT NULL
        AND phone IS NOT NULL AND agreement_accepted_at IS NOT NULL AND submitted_at IS NOT NULL)
  ),
  -- A decision has a decider and a date.
  CONSTRAINT agents_decided       CHECK (status IN ('invited','draft','pending') OR (decided_at IS NOT NULL)),
  -- Nobody is their own super-agent, and only one level of hierarchy.
  CONSTRAINT agents_not_own_parent CHECK (parent_agent_id IS NULL OR parent_agent_id <> id)
);
CREATE INDEX IF NOT EXISTS agents_status_idx ON engagement.agents (status, submitted_at);
CREATE INDEX IF NOT EXISTS agents_parent_idx ON engagement.agents (parent_agent_id) WHERE parent_agent_id IS NOT NULL;

-- The papers an applicant sends: their ID card (both sides) and a photo of the
-- shop. Bytes in object storage; this row is what was sent and where it is.
CREATE TABLE IF NOT EXISTS engagement.agent_documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id      uuid NOT NULL REFERENCES engagement.agents(id) ON DELETE CASCADE,
  kind          text NOT NULL,
  file_key      text NOT NULL,
  file_name     text NOT NULL,
  content_type  text NOT NULL,
  size_bytes    integer NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT agent_documents_kind CHECK (kind IN ('cnic_front','cnic_back','shop_photo')),
  CONSTRAINT agent_documents_size CHECK (size_bytes > 0 AND size_bytes <= 4194304)
);
CREATE INDEX IF NOT EXISTS agent_documents_agent_idx ON engagement.agent_documents (agent_id, created_at);

-- --- Agent money operations --------------------------------------------------

-- Every movement of an agent's money, one row per operation (S31–S35). A float
-- transfer between a super-agent and a sub-agent is one row on the super-agent
-- (`agent_id`) naming the sub-agent (`counterparty_agent_id`).
CREATE TABLE IF NOT EXISTS engagement.agent_transactions (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id                uuid NOT NULL REFERENCES engagement.agents(id),
  kind                    text NOT NULL,
  status                  text NOT NULL DEFAULT 'pending',
  amount_minor            numeric(38,0) NOT NULL,
  fee_minor               numeric(38,0) NOT NULL DEFAULT 0,
  commission_minor        numeric(38,0) NOT NULL DEFAULT 0,
  super_agent_id          uuid REFERENCES engagement.agents(id),
  super_commission_minor  numeric(38,0) NOT NULL DEFAULT 0,
  counterparty_agent_id   uuid REFERENCES engagement.agents(id),
  customer_user_id        uuid,
  entry_id                uuid,
  failure_code            text,
  failure_message         text,
  created_by              uuid NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  completed_at            timestamptz,

  CONSTRAINT agent_tx_kind      CHECK (kind IN ('float_topup','float_distribute','float_recall','cash_in','cash_out','settlement')),
  CONSTRAINT agent_tx_status    CHECK (status IN ('pending','awaiting_otp','posted','failed','expired','canceled')),
  CONSTRAINT agent_tx_amount    CHECK (amount_minor > 0),
  CONSTRAINT agent_tx_fees      CHECK (fee_minor >= 0 AND commission_minor >= 0 AND super_commission_minor >= 0),
  -- The shares of a cash-out fee never exceed it.
  CONSTRAINT agent_tx_shares    CHECK (kind <> 'cash_out' OR commission_minor + super_commission_minor <= fee_minor),
  CONSTRAINT agent_tx_posted    CHECK (status <> 'posted' OR (entry_id IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT agent_tx_transfer  CHECK ((kind IN ('float_distribute','float_recall')) = (counterparty_agent_id IS NOT NULL)),
  CONSTRAINT agent_tx_customer  CHECK ((kind IN ('cash_in','cash_out')) = (customer_user_id IS NOT NULL)),
  CONSTRAINT agent_tx_not_self  CHECK (counterparty_agent_id IS NULL OR counterparty_agent_id <> agent_id)
);
CREATE INDEX IF NOT EXISTS agent_tx_agent_idx ON engagement.agent_transactions (agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_tx_counterparty_idx ON engagement.agent_transactions (counterparty_agent_id, created_at DESC) WHERE counterparty_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_tx_customer_idx ON engagement.agent_transactions (customer_user_id, kind, created_at) WHERE customer_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_tx_pending_idx ON engagement.agent_transactions (status, created_at) WHERE status IN ('pending','awaiting_otp');

-- --- Idempotency -------------------------------------------------------------

-- Doc 12 §2: every money-moving POST takes an Idempotency-Key. A retry with the
-- same key and body is answered from here; the same key with another body is a
-- 409. Scoped to the person, so two people's keys never collide.
CREATE TABLE IF NOT EXISTS engagement.api_idempotency (
  user_id      uuid NOT NULL,
  route        text NOT NULL,
  key          text NOT NULL,
  fingerprint  text NOT NULL,
  status_code  integer,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, route, key)
);

-- --- Audit and outbox --------------------------------------------------------

-- Who did what (P07 §Security "audit"). Append-only by use.
CREATE TABLE IF NOT EXISTS engagement.audit_log (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_kind text NOT NULL,
  subject_id   uuid,
  actor_kind   text NOT NULL,
  actor_id     uuid,
  action       text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT audit_actor_kind CHECK (actor_kind IN ('user','reviewer','system')),
  CONSTRAINT audit_actor_id   CHECK ((actor_kind = 'system') = (actor_id IS NULL))
);
CREATE INDEX IF NOT EXISTS audit_log_subject_idx ON engagement.audit_log (subject_kind, subject_id, created_at DESC);

CREATE TABLE IF NOT EXISTS engagement.outbox (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic         text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text
);
CREATE INDEX IF NOT EXISTS engagement_outbox_pending_idx ON engagement.outbox (published_at, created_at);
