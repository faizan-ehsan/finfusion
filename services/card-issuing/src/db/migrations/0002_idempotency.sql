-- P5.10 — idempotency for the card network's money endpoints.
--
-- Shared Context line 9 asks for "idempotency keys on all money endpoints".
-- Payments has had them since M03; the card network shipped without. Every one
-- of authorize / capture / refund / chargeback mints its own row id per request,
-- and the ledger keys its postings on that id, so the ledger's own dedupe never
-- engaged: a network retry of an authorization placed a *second* hold, and a
-- retried partial capture, refund or dispute moved money twice, bounded only by
-- whatever remained to move.
--
-- One table rather than a column on each of four, because the thing being
-- remembered is a *response*, not a row. A declined authorization must replay
-- as the same 402 without running the controls again; a challenged one must
-- replay with the same challenge; a void has no row of its own at all. Storing
-- the answer is the only shape that covers all five.

CREATE TABLE IF NOT EXISTS cards.idempotency_keys (
  -- Scoped to the caller: two cardholders choosing the same key cannot collide,
  -- and nobody can read another's stored response by guessing theirs.
  user_id       uuid NOT NULL,
  route         text NOT NULL,
  key           text NOT NULL,
  -- SHA-256 of the canonical request body. The same key with a different body
  -- is a client bug, and answering it with the first body's result would be a
  -- silent lie about what happened.
  fingerprint   text NOT NULL,
  -- NULL while the request is in flight. A second request arriving then is
  -- refused rather than run: two concurrent executions of one key is the exact
  -- double-move this table exists to prevent.
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,

  PRIMARY KEY (user_id, route, key),

  CONSTRAINT idem_route_known CHECK (route IN ('authorize','capture','void','refund','chargeback')),
  CONSTRAINT idem_key_shape   CHECK (length(key) BETWEEN 8 AND 255),
  -- Complete means both halves of the answer are present, or neither.
  CONSTRAINT idem_complete_consistent CHECK (
    (status_code IS NULL AND response IS NULL AND completed_at IS NULL) OR
    (status_code IS NOT NULL AND response IS NOT NULL AND completed_at IS NOT NULL)
  )
);

-- The retention sweep deletes by age.
CREATE INDEX IF NOT EXISTS idempotency_keys_created_idx ON cards.idempotency_keys (created_at);
