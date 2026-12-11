-- P5.11 — closing the Phase 5 audit: wallet tokens, and 3-D Secure that can be
-- denied and re-issued.

-- --- Apple Pay / Google Pay, mocked at the adapter ---------------------------
--
-- P05 §Outputs, M05 §1 and §4, the phase plan and requirement A.5 in the
-- traceability matrix all ask for "Apple/Google Pay tokenization mocked at the
-- adapter", and M05 §1's table list names `card_tokens`. Until P5.11 the mobile
-- card screen had a button that said "added to wallet" and did nothing, and the
-- web had no button at all.
--
-- A wallet token is a *second credential for the same card*: the device holds a
-- token reference (a DPAN stand-in) instead of the PAN, and the network maps it
-- back to the card at authorization. That is why it has its own table and its
-- own lifecycle — removing a token from a lost phone must not touch the card,
-- and freezing the card must stop every token on it.

DO $$ BEGIN CREATE TYPE cards.wallet_provider AS ENUM ('apple_pay','google_pay'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE cards.wallet_token_status AS ENUM ('active','removed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS cards.card_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id      uuid NOT NULL REFERENCES cards.cards(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  wallet       cards.wallet_provider NOT NULL,
  device_name  text NOT NULL,
  -- What the device presents in place of the PAN. Unique across the whole
  -- system, because the network resolves a payment to a card by it alone.
  token_ref    text NOT NULL UNIQUE,
  -- The device PAN's last four, which the wallet shows and which differs from
  -- the card's own last four — that difference is how a cardholder tells the
  -- phone's credential from the plastic.
  dpan_last4   text NOT NULL,
  status       cards.wallet_token_status NOT NULL DEFAULT 'active',
  created_at   timestamptz NOT NULL DEFAULT now(),
  removed_at   timestamptz,

  CONSTRAINT card_tokens_dpan_last4 CHECK (dpan_last4 ~ '^[0-9]{4}$'),
  CONSTRAINT card_tokens_device_name CHECK (length(btrim(device_name)) BETWEEN 1 AND 60),
  CONSTRAINT card_tokens_removed_has_timestamp CHECK ((status = 'removed') = (removed_at IS NOT NULL)),
  -- Never the network token or anything shaped like a PAN in the reference.
  CONSTRAINT card_tokens_ref_not_pan CHECK (token_ref !~ '^[0-9]{12,19}$')
);
CREATE INDEX IF NOT EXISTS card_tokens_card_idx ON cards.card_tokens (card_id, status);
-- One active token per card, wallet and device: adding the same card to the
-- same phone twice is a retry, not a second credential.
CREATE UNIQUE INDEX IF NOT EXISTS card_tokens_one_active_per_device
  ON cards.card_tokens (card_id, wallet, lower(device_name)) WHERE status = 'active';

-- Which wallet presented the card, if one did. Shown on the transaction, and a
-- signal M12 will want: a first purchase through a newly added wallet is the
-- classic shape of a provisioning fraud.
ALTER TABLE cards.authorizations ADD COLUMN IF NOT EXISTS wallet cards.wallet_provider;

-- --- 3-D Secure: deny, and re-issue -------------------------------------------
--
-- `denied`: the cardholder said "this was not me". The screens docs give the
-- challenge screen approve *and* deny and a `denied` state; until P5.11 the only
-- way out was to leave the page and let the challenge expire.
--
-- `superseded`: `POST /3ds/challenge` (named in P05 §API and M05 §8, and
-- missing until P5.11) re-issues the challenge for a pending authorization with
-- a fresh code. Codes are stored only as hashes, so "fetch the challenge" can
-- only ever mean "issue a new one"; the old one is marked superseded rather
-- than deleted, so the trail shows every code that was ever live.
--
-- Added outside any use in this file: a new enum value cannot be used in the
-- transaction that adds it.
ALTER TYPE cards.three_ds_status ADD VALUE IF NOT EXISTS 'denied';
ALTER TYPE cards.three_ds_status ADD VALUE IF NOT EXISTS 'superseded';
