-- Notification tables in the notify schema (search_path = notify).

DO $$ BEGIN
  CREATE TYPE notify_channel AS ENUM ('email','sms','push','in_app');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE delivery_status AS ENUM ('queued','sent','failed');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  category   text NOT NULL,
  title      text NOT NULL,
  body       text NOT NULL,
  data       jsonb,
  read       boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, read);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  channel     notify_channel NOT NULL,
  category    text NOT NULL,
  destination text,
  status      delivery_status NOT NULL DEFAULT 'queued',
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id  uuid NOT NULL,
  category text NOT NULL,
  email    boolean NOT NULL DEFAULT true,
  sms      boolean NOT NULL DEFAULT true,
  push     boolean NOT NULL DEFAULT true,
  in_app   boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS preferences_uq ON notification_preferences (user_id, category);

CREATE TABLE IF NOT EXISTS push_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  platform   text NOT NULL,
  token      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS push_tokens_uq ON push_tokens (token);
