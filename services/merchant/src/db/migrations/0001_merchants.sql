-- M06 — merchants, their verification, and the people who run them.
--
-- As in card-issuing, the constraints are the point: each one is a rule that
-- would otherwise live only in a service method, and M04 proved what that costs
-- (a counter that drifted from its rows, noticed only by a CHECK).

CREATE SCHEMA IF NOT EXISTS merchant;

-- --- Enums -------------------------------------------------------------------

DO $$ BEGIN CREATE TYPE merchant.business_type AS ENUM ('individual','sole_proprietor','partnership','company','nonprofit'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Mirrors identity-kyc's case status for this merchant's current case, plus
-- `not_started` for a merchant that has not uploaded anything yet.
DO $$ BEGIN CREATE TYPE merchant.kyb_status AS ENUM ('not_started','draft','in_review','more_info','approved','rejected'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE merchant.merchant_status AS ENUM ('active','suspended'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The team roles. What each may do is `src/access/rbac.ts`, not the database:
-- a permission table would be a second copy of that file, and the first edit to
-- one of them would make the two disagree.
DO $$ BEGIN CREATE TYPE merchant.member_role AS ENUM ('owner','admin','developer','finance','support','cashier','viewer'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE merchant.invite_status AS ENUM ('pending','accepted','declined','revoked','expired'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --- Merchants ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS merchant.merchants (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id         uuid NOT NULL,

  -- What customers see, on checkout, receipts and their activity feed.
  display_name          text NOT NULL,
  -- What the business is registered as. Required to submit KYB, not to start.
  legal_name            text,
  business_type         merchant.business_type,
  country               text NOT NULL,
  -- ISO 18245 merchant category code — the same four digits the card network
  -- simulator (M05) decides MCC controls on.
  mcc                   text,
  website               text,
  description           text,
  support_email         text,
  support_phone         text,
  -- The line on a customer's card statement. Card networks cap it at 22.
  statement_descriptor  text,
  default_asset         text NOT NULL DEFAULT 'USD',
  brand_color           text NOT NULL DEFAULT '#4F46E5',
  vat_number            text,

  status                merchant.merchant_status NOT NULL DEFAULT 'active',
  kyb_status            merchant.kyb_status NOT NULL DEFAULT 'not_started',
  kyb_case_id           uuid,
  kyb_reason            text,
  kyb_submitted_at      timestamptz,
  kyb_decided_at        timestamptz,
  -- When the sync job last asked identity-kyc about this merchant. The job takes
  -- the least recently checked first, so a merchant whose case cannot be read
  -- goes to the back of the queue instead of blocking it — the starvation P5.10
  -- found in the card expiry job, not repeated here.
  kyb_synced_at         timestamptz,
  -- Set once, when KYB is first approved. Live API keys exist only after it.
  live_enabled_at       timestamptz,

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT merchants_display_name_len CHECK (char_length(display_name) BETWEEN 2 AND 60),
  CONSTRAINT merchants_legal_name_len   CHECK (legal_name IS NULL OR char_length(legal_name) BETWEEN 2 AND 120),
  CONSTRAINT merchants_country_shape    CHECK (country ~ '^[A-Z]{2}$'),
  CONSTRAINT merchants_mcc_shape        CHECK (mcc IS NULL OR mcc ~ '^[0-9]{4}$'),
  CONSTRAINT merchants_asset_shape      CHECK (default_asset ~ '^[A-Z]{3}$'),
  CONSTRAINT merchants_brand_shape      CHECK (brand_color ~ '^#[0-9A-Fa-f]{6}$'),
  CONSTRAINT merchants_descriptor_shape CHECK (statement_descriptor IS NULL OR statement_descriptor ~ '^[A-Z0-9 .*&-]{5,22}$'),
  CONSTRAINT merchants_email_shape      CHECK (support_email IS NULL OR support_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),

  -- A case exists for every status past `not_started`, and none before it.
  CONSTRAINT merchants_kyb_case_present CHECK ((kyb_status = 'not_started') = (kyb_case_id IS NULL)),
  -- Live mode is a consequence of approval and nothing else. A merchant could
  -- later be suspended (status) without losing the fact it was once verified,
  -- which is why this is one-directional.
  CONSTRAINT merchants_live_needs_kyb   CHECK (live_enabled_at IS NULL OR kyb_decided_at IS NOT NULL),
  -- The reason travels with the outcomes that have one.
  CONSTRAINT merchants_kyb_reason       CHECK (kyb_status NOT IN ('more_info','rejected') OR kyb_reason IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS merchants_owner_idx ON merchant.merchants (owner_user_id);
-- The KYB sync job's only query.
CREATE INDEX IF NOT EXISTS merchants_kyb_pending_idx ON merchant.merchants (kyb_synced_at NULLS FIRST)
  WHERE kyb_status IN ('in_review','more_info');

-- Ultimate beneficial owners, declared for KYB. Personal data kept to what a
-- reviewer needs: a name, a share, a nationality and whether they direct.
CREATE TABLE IF NOT EXISTS merchant.merchant_ubos (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id      uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  full_name        text NOT NULL,
  ownership_pct    integer NOT NULL,
  nationality      text NOT NULL,
  is_director      boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ubos_name_len      CHECK (char_length(full_name) BETWEEN 2 AND 120),
  -- Zero is legitimate for a director who owns nothing.
  CONSTRAINT ubos_pct_range     CHECK (ownership_pct BETWEEN 0 AND 100),
  CONSTRAINT ubos_nationality   CHECK (nationality ~ '^[A-Z]{2}$')
);
CREATE INDEX IF NOT EXISTS merchant_ubos_merchant_idx ON merchant.merchant_ubos (merchant_id);

-- --- Team --------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS merchant.merchant_members (
  merchant_id  uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  role         merchant.member_role NOT NULL,
  invited_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, user_id)
);
-- Exactly one owner per merchant is enforced here, not remembered: a second
-- owner row is a unique violation, whatever the code path.
CREATE UNIQUE INDEX IF NOT EXISTS merchant_members_one_owner
  ON merchant.merchant_members (merchant_id) WHERE role = 'owner';
-- "Which merchants am I in?" — the merchant switcher, on every portal load.
CREATE INDEX IF NOT EXISTS merchant_members_user_idx ON merchant.merchant_members (user_id);

CREATE TABLE IF NOT EXISTS merchant.merchant_invites (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  invitee_user_id   uuid NOT NULL,
  -- The handle as the inviter typed it (@tag, email or phone), for the team
  -- table. Resolved to a user at invite time, so a later change of email does
  -- not re-point the invite.
  invitee_label     text NOT NULL,
  role              merchant.member_role NOT NULL,
  status            merchant.invite_status NOT NULL DEFAULT 'pending',
  invited_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  responded_at      timestamptz,

  -- Ownership is never granted by invitation.
  CONSTRAINT invites_not_owner      CHECK (role <> 'owner'),
  CONSTRAINT invites_responded      CHECK ((status IN ('pending','expired')) = (responded_at IS NULL)),
  CONSTRAINT invites_expiry_future  CHECK (expires_at > created_at)
);
-- One live invitation per person per merchant.
CREATE UNIQUE INDEX IF NOT EXISTS merchant_invites_one_pending
  ON merchant.merchant_invites (merchant_id, invitee_user_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS merchant_invites_invitee_idx
  ON merchant.merchant_invites (invitee_user_id) WHERE status = 'pending';

-- Per-person, per-event notification choices (portal #34). Only *overrides*
-- are stored; the defaults are a function of role in `notification-prefs.ts`,
-- so adding an event does not need a backfill.
CREATE TABLE IF NOT EXISTS merchant.notification_prefs (
  merchant_id  uuid NOT NULL,
  user_id      uuid NOT NULL,
  event_key    text NOT NULL,
  enabled      boolean NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, user_id, event_key),
  FOREIGN KEY (merchant_id, user_id)
    REFERENCES merchant.merchant_members(merchant_id, user_id) ON DELETE CASCADE
);

-- --- Audit -------------------------------------------------------------------

-- Who did what to a merchant (P06 §Security "audit"). Append-only by use: the
-- service has no update or delete path for it.
CREATE TABLE IF NOT EXISTS merchant.audit_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  actor_kind     text NOT NULL,
  -- A user id, an API key id, or null for the service itself.
  actor_id       uuid,
  action         text NOT NULL,
  target         text,
  detail         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT audit_actor_kind CHECK (actor_kind IN ('user','api_key','system')),
  CONSTRAINT audit_actor_id   CHECK ((actor_kind = 'system') = (actor_id IS NULL))
);
CREATE INDEX IF NOT EXISTS audit_log_merchant_idx ON merchant.audit_log (merchant_id, created_at DESC);

-- --- Outbox ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS merchant.outbox (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic         text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text
);
CREATE INDEX IF NOT EXISTS merchant_outbox_pending_idx ON merchant.outbox (published_at, created_at);
