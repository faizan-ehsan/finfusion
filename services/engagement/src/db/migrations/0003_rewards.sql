-- M07 (P7.3) — rewards: cashback campaigns, loyalty points, referrals, promo
-- codes and missions. Every rupee a reward pays is S36 from the campaign's own
-- account (`EXPENSE:SYSTEM:REWARDS:<CODE>:PKR`); every point is S37/S38
-- against `LIABILITY:SYSTEM:LOYALTY_POINTS:PKR` (ADR-019 §2, §3).

-- --- Campaigns -----------------------------------------------------------------
-- One row per programme that can pay: a cashback rule, the referral programme,
-- the missions' cash prizes, a promo campaign. The code is the ledger account's
-- context, so each campaign's spend is its own balance; `spent_minor` is the
-- budget check, moved atomically with each grant.
CREATE TABLE IF NOT EXISTS engagement.campaigns (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                text NOT NULL,
  name                text NOT NULL,
  description         text,
  kind                text NOT NULL,
  status              text NOT NULL DEFAULT 'draft',
  -- Cashback rules (kind = 'cashback').
  trigger             text,
  category            text,
  percent_bps         integer,
  max_per_grant_minor numeric(38,0),
  per_user_limit      integer,
  budget_minor        numeric(38,0) NOT NULL,
  spent_minor         numeric(38,0) NOT NULL DEFAULT 0,
  starts_at           timestamptz,
  ends_at             timestamptz,
  created_by          uuid,
  submitted_at        timestamptz,
  approved_by         uuid,
  approved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaigns_code_uq     UNIQUE (code),
  CONSTRAINT campaigns_code_shape  CHECK (code ~ '^[A-Z][A-Z0-9_]{1,39}$'),
  CONSTRAINT campaigns_kind        CHECK (kind IN ('cashback','referral','mission','promo')),
  CONSTRAINT campaigns_status      CHECK (status IN ('draft','pending_approval','active','paused','ended')),
  CONSTRAINT campaigns_trigger     CHECK (trigger IS NULL OR trigger IN ('bill_paid','topup','merchant_payment')),
  CONSTRAINT campaigns_cashback    CHECK (kind <> 'cashback' OR (trigger IS NOT NULL AND percent_bps BETWEEN 1 AND 10000 AND max_per_grant_minor > 0)),
  CONSTRAINT campaigns_budget      CHECK (budget_minor > 0 AND spent_minor >= 0 AND spent_minor <= budget_minor),
  CONSTRAINT campaigns_per_user    CHECK (per_user_limit IS NULL OR per_user_limit > 0),
  CONSTRAINT campaigns_window      CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at),
  -- Four eyes: whoever approves a campaign did not write it.
  CONSTRAINT campaigns_four_eyes   CHECK (approved_by IS NULL OR created_by IS NULL OR approved_by <> created_by)
);
CREATE INDEX IF NOT EXISTS campaigns_active_idx ON engagement.campaigns (kind, trigger) WHERE status = 'active';

-- --- What happened elsewhere ------------------------------------------------------
-- Events forwarded by payments and merchant (their outboxes' second destination),
-- one row per event id: at-least-once in, exactly-once processed.
CREATE TABLE IF NOT EXISTS engagement.reward_events (
  event_id      uuid PRIMARY KEY,
  topic         text NOT NULL,
  user_id       uuid NOT NULL,
  metric        text NOT NULL,
  source_id     uuid NOT NULL,
  asset         text NOT NULL,
  amount_minor  numeric(38,0) NOT NULL,
  category      text,
  occurred_at   timestamptz NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  CONSTRAINT reward_events_metric CHECK (metric IN ('bill','topup','merchant','p2p')),
  CONSTRAINT reward_events_amount CHECK (amount_minor >= 0)
);
CREATE INDEX IF NOT EXISTS reward_events_user_idx ON engagement.reward_events (user_id, metric, occurred_at);
CREATE INDEX IF NOT EXISTS reward_events_due_idx ON engagement.reward_events (received_at) WHERE processed_at IS NULL;

-- --- Money paid (S36) -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS engagement.reward_grants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id   uuid NOT NULL REFERENCES engagement.campaigns(id),
  user_id       uuid NOT NULL,
  kind          text NOT NULL,
  -- What earned it: the event, the referral, the promo redemption, the mission claim.
  source_kind   text NOT NULL,
  source_id     uuid NOT NULL,
  amount_minor  numeric(38,0) NOT NULL,
  -- For a cashback: what was paid, so a history can say "10% of Rs 1,500".
  basis_minor   numeric(38,0),
  description   text NOT NULL,
  status        text NOT NULL DEFAULT 'pending',
  entry_id      uuid,
  failure_code  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  CONSTRAINT reward_grants_once    UNIQUE (campaign_id, user_id, source_kind, source_id),
  CONSTRAINT reward_grants_kind    CHECK (kind IN ('cashback','referral_inviter','referral_invitee','promo','mission')),
  CONSTRAINT reward_grants_status  CHECK (status IN ('pending','posted','failed')),
  CONSTRAINT reward_grants_amount  CHECK (amount_minor > 0),
  CONSTRAINT reward_grants_posted  CHECK (status <> 'posted' OR (entry_id IS NOT NULL AND completed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS reward_grants_user_idx ON engagement.reward_grants (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS reward_grants_campaign_idx ON engagement.reward_grants (campaign_id, created_at DESC);
CREATE INDEX IF NOT EXISTS reward_grants_pending_idx ON engagement.reward_grants (created_at) WHERE status = 'pending';

-- --- Loyalty points (S37, S38) ----------------------------------------------------
-- A person's balance is the sum of their posted earns less their redemptions
-- (pending ones too, so two at once cannot spend the same points). The ledger
-- holds the total as one liability; `GET /admin/rewards` reconciles the two.
CREATE TABLE IF NOT EXISTS engagement.points_transactions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  kind          text NOT NULL,
  points        bigint NOT NULL,
  value_minor   numeric(38,0) NOT NULL,
  source_kind   text NOT NULL,
  source_id     uuid NOT NULL,
  description   text NOT NULL,
  status        text NOT NULL DEFAULT 'pending',
  entry_id      uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  CONSTRAINT points_once     UNIQUE (user_id, kind, source_kind, source_id),
  CONSTRAINT points_kind     CHECK (kind IN ('earn','redeem')),
  CONSTRAINT points_status   CHECK (status IN ('pending','posted','failed')),
  CONSTRAINT points_positive CHECK (points > 0 AND value_minor > 0),
  CONSTRAINT points_posted   CHECK (status <> 'posted' OR (entry_id IS NOT NULL AND completed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS points_user_idx ON engagement.points_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS points_pending_idx ON engagement.points_transactions (created_at) WHERE status = 'pending';

-- --- Referrals ------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS engagement.referral_codes (
  user_id     uuid PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT referral_code_shape CHECK (code ~ '^FF[A-Z0-9]{6}$')
);

CREATE TABLE IF NOT EXISTS engagement.referrals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inviter_user_id  uuid NOT NULL,
  -- One inviter per person, for ever.
  invitee_user_id  uuid NOT NULL UNIQUE,
  code             text NOT NULL,
  status           text NOT NULL DEFAULT 'pending',
  qualifying_event uuid,
  qualified_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT referrals_status  CHECK (status IN ('pending','rewarded')),
  CONSTRAINT referrals_not_self CHECK (inviter_user_id <> invitee_user_id)
);
CREATE INDEX IF NOT EXISTS referrals_inviter_idx ON engagement.referrals (inviter_user_id, created_at DESC);

-- --- Promo codes ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS engagement.promo_codes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id       uuid NOT NULL REFERENCES engagement.campaigns(id),
  code              text NOT NULL UNIQUE,
  description       text,
  reward_minor      numeric(38,0) NOT NULL,
  max_redemptions   integer NOT NULL,
  redeemed_count    integer NOT NULL DEFAULT 0,
  expires_at        timestamptz NOT NULL,
  status            text NOT NULL DEFAULT 'active',
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promo_code_shape   CHECK (code ~ '^[A-Z0-9]{4,20}$'),
  CONSTRAINT promo_status       CHECK (status IN ('active','disabled')),
  CONSTRAINT promo_reward       CHECK (reward_minor > 0),
  CONSTRAINT promo_redemptions  CHECK (max_redemptions > 0 AND redeemed_count >= 0 AND redeemed_count <= max_redemptions)
);

CREATE TABLE IF NOT EXISTS engagement.promo_redemptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promo_id    uuid NOT NULL REFERENCES engagement.promo_codes(id),
  user_id     uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- Once per person per code.
  CONSTRAINT promo_redemptions_once UNIQUE (promo_id, user_id)
);
CREATE INDEX IF NOT EXISTS promo_redemptions_user_idx ON engagement.promo_redemptions (user_id, created_at DESC);

-- Wrong codes, for the abuse limit: guessing is throttled per person.
CREATE TABLE IF NOT EXISTS engagement.promo_attempts (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL,
  code        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS promo_attempts_user_idx ON engagement.promo_attempts (user_id, created_at DESC);

-- --- Missions -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS engagement.missions (
  code          text PRIMARY KEY,
  title         text NOT NULL,
  description   text NOT NULL,
  metric        text NOT NULL,
  target        integer NOT NULL,
  period        text NOT NULL,
  reward_points integer NOT NULL DEFAULT 0,
  reward_minor  numeric(38,0) NOT NULL DEFAULT 0,
  active        boolean NOT NULL DEFAULT true,
  sort          integer NOT NULL DEFAULT 0,
  CONSTRAINT missions_metric CHECK (metric IN ('bill','topup','merchant','p2p','cash_in')),
  CONSTRAINT missions_period CHECK (period IN ('once','week')),
  CONSTRAINT missions_target CHECK (target > 0),
  -- Exactly one prize: points or rupees.
  CONSTRAINT missions_prize  CHECK ((reward_points > 0) <> (reward_minor > 0))
);

CREATE TABLE IF NOT EXISTS engagement.mission_claims (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mission_code  text NOT NULL REFERENCES engagement.missions(code),
  user_id       uuid NOT NULL,
  -- 'once', or the Pakistan week it was for ('2026-W45').
  period_key    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mission_claims_once UNIQUE (mission_code, user_id, period_key)
);
CREATE INDEX IF NOT EXISTS mission_claims_user_idx ON engagement.mission_claims (user_id, created_at DESC);

-- --- Seeds: the owner's programmes (ADR-019 §2) -------------------------------------------
INSERT INTO engagement.campaigns (code, name, description, kind, status, trigger, percent_bps, max_per_grant_minor, budget_minor, starts_at, approved_at)
VALUES ('BILLS10', '10% back on bills', '10% cashback on every bill you pay, up to Rs 200 a bill.', 'cashback', 'active', 'bill_paid', 1000, 20000, 10000000, now(), now())
ON CONFLICT (code) DO NOTHING;

INSERT INTO engagement.campaigns (code, name, description, kind, status, budget_minor, starts_at, approved_at)
VALUES
  ('REFERRAL', 'Invite friends', 'Rs 200, 300 or 500 for each friend who joins, verifies and makes a first payment of Rs 500; Rs 100 for them.', 'referral', 'active', 100000000, now(), now()),
  ('MISSIONS', 'Missions', 'Cash prizes for completing missions.', 'mission', 'active', 10000000, now(), now()),
  ('WELCOME', 'Welcome promo', 'Rs 100 for new customers with a promo code.', 'promo', 'active', 10000000, now(), now())
ON CONFLICT (code) DO NOTHING;

INSERT INTO engagement.promo_codes (campaign_id, code, description, reward_minor, max_redemptions, expires_at)
SELECT id, 'WELCOME100', 'Rs 100 welcome bonus', 10000, 1000, now() + interval '365 days'
FROM engagement.campaigns WHERE code = 'WELCOME'
ON CONFLICT (code) DO NOTHING;

INSERT INTO engagement.missions (code, title, description, metric, target, period, reward_points, reward_minor, sort) VALUES
  ('FIRST_BILL',     'Pay your first bill',        'Pay any bill from your wallet.',                      'bill',     1, 'once', 100, 0,    10),
  ('BILLS_3_WEEK',   'Three bills this week',      'Pay three bills in one week. Do it every week to keep your streak.', 'bill', 3, 'week', 300, 0, 20),
  ('SEND_A_FRIEND',  'Send money to a friend',     'Send money to anyone with a FinFusion @tag.',          'p2p',      1, 'once', 50,  0,    30),
  ('TOPUP_TWICE',    'Top up twice',               'Top up a phone two times.',                           'topup',    2, 'once', 100, 0,    40),
  ('SHOP_LOCAL',     'Pay a shop',                 'Pay a FinFusion business from your wallet.',          'merchant', 1, 'once', 100, 0,    50),
  ('FIRST_CASH_IN',  'Add cash at an agent',       'Deposit cash at any FinFusion agent.',                'cash_in',  1, 'once', 0,   5000, 60)
ON CONFLICT (code) DO NOTHING;
