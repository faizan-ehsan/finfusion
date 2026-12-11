-- Profile tables in the identity schema (search_path = identity).

DO $$ BEGIN
  CREATE TYPE profile_type AS ENUM ('personal','business','freelancer');
EXCEPTION WHEN duplicate_object THEN null; END $$;

DO $$ BEGIN
  CREATE TYPE member_role AS ENUM ('owner','admin','member','viewer');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS profiles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id    uuid NOT NULL,
  type             profile_type NOT NULL DEFAULT 'personal',
  display_name     text NOT NULL,
  legal_name       text,
  avatar_key       text,
  primary_currency text NOT NULL DEFAULT 'USD',
  locale           text NOT NULL DEFAULT 'en',
  country          text,
  is_default       boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS profiles_owner_idx ON profiles (owner_user_id);

CREATE TABLE IF NOT EXISTS profile_members (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL,
  role       member_role NOT NULL DEFAULT 'member',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS profile_members_uq ON profile_members (profile_id, user_id);

CREATE TABLE IF NOT EXISTS contacts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL,
  name          text NOT NULL,
  tag           text,
  email         text,
  phone         text,
  favorite      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contacts_owner_idx ON contacts (owner_user_id);
