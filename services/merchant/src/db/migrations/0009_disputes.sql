-- P6.8 — the disputes resolution center: both sides, evidence, a freeze while
-- it is decided, and the money returned on loss (posting schemes §3f S26–S28,
-- S30; ADR-014 §3–§4).
--
-- ## Two ways in
--
-- A **customer** disputes a payment they made, from FinFusion (`source =
-- 'customer'`); or a cardholder disputes a card purchase at the issuer, and the
-- card network's chargeback (S20, already posted) arrives here (`source =
-- 'chargeback'`, with card-issuing's `chargeback_id`). Either way the
-- merchant's money behind it is frozen (S26) and the merchant answers.
--
-- ## The freeze is per payment, like a refund
--
-- The disputed amount less its proportional fee is drawn as a refund would be
-- (ADR-014 §2, §5): that payment's reserve in proportion, then its pending, then
-- `SETTLED`. What `SETTLED` cannot cover is recorded as `unfrozen` and never
-- refused (§4): a dispute is the customer's right. The split is stored, because
-- S27 returns it to the same places — or to `SETTLED` when the payment has
-- settled (or its reserve been released) in the meantime, so no money is ever
-- returned to a bucket that has already been emptied for good.
--
-- ## Every amount adds up
--
-- `fee_back + frozen(reserve, pending, settled) + unfrozen = amount`, held by a
-- CHECK, as is every resolved state having its resolution date and every money
-- step its entry.

DO $$ BEGIN
  CREATE TYPE merchant.dispute_state AS ENUM ('open', 'evidence', 'review', 'won', 'lost', 'withdrawn');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS merchant.disputes (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id             uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                    merchant.key_mode NOT NULL,
  payment_id              uuid NOT NULL REFERENCES merchant.payments(id),
  -- The FinFusion customer. Null only for a test-mode dispute the business
  -- simulated on a test payment nobody signed in for.
  customer_user_id        uuid,
  source                  text NOT NULL,
  -- card-issuing's chargeback: the cardholder's (source chargeback), or the one
  -- this service asked for when a card customer's dispute was lost.
  chargeback_id           uuid,
  card_leg_done           boolean NOT NULL DEFAULT false,
  reason_code             text NOT NULL,
  reason                  text NOT NULL,
  state                   merchant.dispute_state NOT NULL DEFAULT 'open',
  method                  merchant.payment_method NOT NULL,
  asset                   text NOT NULL,
  amount_minor            bigint NOT NULL,
  fee_back_minor          bigint NOT NULL DEFAULT 0,
  frozen_reserve_minor    bigint NOT NULL DEFAULT 0,
  frozen_pending_minor    bigint NOT NULL DEFAULT 0,
  frozen_settled_minor    bigint NOT NULL DEFAULT 0,
  unfrozen_minor          bigint NOT NULL DEFAULT 0,
  -- Where S27 returned the frozen money (won or withdrawn).
  released_reserve_minor  bigint,
  released_pending_minor  bigint,
  released_settled_minor  bigint,
  -- On loss: the 15.00 fee, what of it SETTLED paid, the rest a debt.
  dispute_fee_minor       bigint NOT NULL DEFAULT 0,
  fee_paid_minor          bigint NOT NULL DEFAULT 0,
  freeze_entry_id         uuid,
  release_entry_id        uuid,
  loss_entry_id           uuid,
  fee_entry_id            uuid,
  -- A wallet customer repaid on loss is told for their feed, like a refund.
  customer_side           text NOT NULL DEFAULT 'none',
  -- Which money step is owed: the freeze, the release, the repayment, or none.
  money_state             text NOT NULL DEFAULT 'freezing',
  attempts                integer NOT NULL DEFAULT 0,
  next_attempt_at         timestamptz,
  last_error              text,
  evidence_due_at         timestamptz NOT NULL,
  submitted_at            timestamptz,
  decided_by              text,
  decided_by_user         uuid,
  decision_note           text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  resolved_at             timestamptz,

  CONSTRAINT dispute_source       CHECK (source IN ('customer', 'chargeback')),
  CONSTRAINT dispute_chargeback   CHECK (source <> 'chargeback' OR (chargeback_id IS NOT NULL AND method = 'card' AND mode = 'live')),
  CONSTRAINT dispute_customer     CHECK (mode = 'test' OR customer_user_id IS NOT NULL),
  CONSTRAINT dispute_amounts      CHECK (
    amount_minor > 0 AND fee_back_minor >= 0 AND frozen_reserve_minor >= 0 AND frozen_pending_minor >= 0
    AND frozen_settled_minor >= 0 AND unfrozen_minor >= 0
    AND fee_back_minor + frozen_reserve_minor + frozen_pending_minor + frozen_settled_minor + unfrozen_minor = amount_minor
  ),
  CONSTRAINT dispute_release      CHECK (
    (released_settled_minor IS NULL) = (released_reserve_minor IS NULL)
    AND (released_settled_minor IS NULL) = (released_pending_minor IS NULL)
    AND (released_settled_minor IS NULL OR (
      released_reserve_minor >= 0 AND released_pending_minor >= 0 AND released_settled_minor >= 0
      AND released_reserve_minor + released_pending_minor + released_settled_minor
        = frozen_reserve_minor + frozen_pending_minor + frozen_settled_minor
    ))
    AND (released_settled_minor IS NULL OR state IN ('won', 'withdrawn'))
  ),
  CONSTRAINT dispute_fee          CHECK (dispute_fee_minor >= 0 AND fee_paid_minor >= 0 AND fee_paid_minor <= dispute_fee_minor AND (dispute_fee_minor = 0 OR state = 'lost')),
  CONSTRAINT dispute_resolved     CHECK ((state IN ('won', 'lost', 'withdrawn')) = (resolved_at IS NOT NULL)),
  CONSTRAINT dispute_decided_by   CHECK (decided_by IS NULL OR decided_by IN ('platform', 'merchant', 'customer', 'deadline')),
  CONSTRAINT dispute_withdrawn    CHECK (state <> 'withdrawn' OR (source = 'customer' AND decided_by = 'customer')),
  CONSTRAINT dispute_customer_side CHECK (customer_side IN ('none', 'pending', 'done')),
  CONSTRAINT dispute_money_state  CHECK (money_state IN ('freezing', 'frozen', 'releasing', 'repaying', 'done')),
  -- Live money that moved was posted; test mode posts nothing (ADR-014 §7).
  CONSTRAINT dispute_freeze_entry CHECK (mode = 'test' OR money_state = 'freezing'
    OR freeze_entry_id IS NOT NULL OR frozen_reserve_minor + frozen_pending_minor + frozen_settled_minor = 0),
  CONSTRAINT dispute_done         CHECK (money_state <> 'done' OR state IN ('won', 'lost', 'withdrawn'))
);

-- One dispute at a time per payment.
CREATE UNIQUE INDEX IF NOT EXISTS disputes_active_payment_uq ON merchant.disputes (payment_id)
  WHERE state IN ('open', 'evidence', 'review');
-- A chargeback opens one dispute, however often the network says so.
CREATE UNIQUE INDEX IF NOT EXISTS disputes_chargeback_uq ON merchant.disputes (chargeback_id)
  WHERE source = 'chargeback';
CREATE INDEX IF NOT EXISTS disputes_merchant_idx ON merchant.disputes (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS disputes_customer_idx ON merchant.disputes (customer_user_id, created_at DESC) WHERE customer_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS disputes_due_idx ON merchant.disputes (evidence_due_at) WHERE state IN ('open', 'evidence');
CREATE INDEX IF NOT EXISTS disputes_review_idx ON merchant.disputes (created_at) WHERE state = 'review';
CREATE INDEX IF NOT EXISTS disputes_money_idx ON merchant.disputes (next_attempt_at)
  WHERE money_state IN ('freezing', 'releasing', 'repaying') OR customer_side = 'pending';

-- The thread: messages, evidence files and state changes, both sides, in order.
CREATE TABLE IF NOT EXISTS merchant.dispute_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Same-transaction rows share now(); the thread is ordered by this, not by time.
  seq           bigint GENERATED ALWAYS AS IDENTITY,
  dispute_id    uuid NOT NULL REFERENCES merchant.disputes(id) ON DELETE CASCADE,
  party         text NOT NULL,
  kind          text NOT NULL,
  body          text,
  file_key      text,
  file_name     text,
  content_type  text,
  size_bytes    integer,
  state_from    merchant.dispute_state,
  state_to      merchant.dispute_state,
  actor_id      uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT dispute_item_party   CHECK (party IN ('merchant', 'customer', 'platform', 'system')),
  CONSTRAINT dispute_item_kind    CHECK (kind IN ('state', 'message', 'file')),
  CONSTRAINT dispute_item_message CHECK (kind <> 'message' OR (body IS NOT NULL AND length(body) BETWEEN 1 AND 4000)),
  CONSTRAINT dispute_item_file    CHECK (kind <> 'file' OR (file_key IS NOT NULL AND file_name IS NOT NULL
    AND content_type IS NOT NULL AND size_bytes > 0)),
  CONSTRAINT dispute_item_state   CHECK (kind <> 'state' OR state_to IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS dispute_items_thread_idx ON merchant.dispute_items (dispute_id, seq);

-- What lost disputes returned to the customer, per payment: a refund cannot
-- return it a second time.
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS disputed_minor bigint NOT NULL DEFAULT 0;
