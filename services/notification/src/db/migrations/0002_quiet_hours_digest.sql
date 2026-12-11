-- Phase 0–7 audit: what M01 asked of the notification service and it did not
-- have. Runs with search_path = notify.
--
--  * Quiet hours (mobile #94 "per-category toggles, quiet hours"): between the
--    two times, in the person's own time zone, nothing buzzes — no push, no
--    SMS. The in-app inbox still fills, and security notices still go out:
--    a sign-in at 3 a.m. is exactly the one a person must hear about.
--  * The digest (M01 §4 "digest scheduler"): once a day, at the hour the person
--    picked, one summary of what they have not read.
CREATE TABLE IF NOT EXISTS user_settings (
  user_id         uuid PRIMARY KEY,
  quiet_enabled   boolean  NOT NULL DEFAULT false,
  quiet_start     smallint NOT NULL DEFAULT 1320 CHECK (quiet_start BETWEEN 0 AND 1439),  -- minutes after midnight (22:00)
  quiet_end       smallint NOT NULL DEFAULT 420  CHECK (quiet_end BETWEEN 0 AND 1439),    -- 07:00
  time_zone       text     NOT NULL DEFAULT 'Asia/Karachi',
  digest_enabled  boolean  NOT NULL DEFAULT false,
  digest_hour     smallint NOT NULL DEFAULT 8 CHECK (digest_hour BETWEEN 0 AND 23),
  last_digest_at  timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_settings_digest_idx ON user_settings (digest_hour) WHERE digest_enabled;
