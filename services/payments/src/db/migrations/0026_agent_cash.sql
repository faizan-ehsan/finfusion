-- P7.2 — cash-in and cash-out at a FinFusion agent (M07, S31/S32), the
-- customer's side.
--
-- The engagement service runs the operation and posts it; this service answers
-- the two questions only it can, exactly as it does for merchant payments
-- (migration 0022):
--
--   1. **Tier limits (ADR-010).** A cash-out is money leaving the wallet, so it
--      counts against the daily, monthly and per-payment limits and the
--      velocity check: `outbound_usd`, the single source those checks read,
--      gains it. A cash-in is money arriving and is not in it.
--   2. **The feed.** "Cash-out at Raza General Store −5,075.00" in the
--      customer's history, and a receipt like every other movement.
--
-- One row per agent operation, keyed by the engagement service's id.

CREATE TABLE IF NOT EXISTS agent_cash (
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL,
  kind             text NOT NULL,
  agent_id         uuid NOT NULL,
  -- The shop's name and code as they were at the time: a receipt that renamed
  -- itself when the shop did would no longer be a record.
  agent_name       text NOT NULL,
  agent_code       text NOT NULL,
  asset            text NOT NULL,
  -- The cash handed over; the fee is on top for a cash-out.
  amount_minor     numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  fee_minor        numeric(38,0) NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  usd_minor        numeric(38,0) NOT NULL DEFAULT 0 CHECK (usd_minor >= 0),
  status           text NOT NULL DEFAULT 'pending',
  entry_id         uuid,
  failure_reason   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT agent_cash_kind      CHECK (kind IN ('cash_in', 'cash_out')),
  CONSTRAINT agent_cash_status    CHECK (status IN ('pending', 'completed', 'failed')),
  CONSTRAINT agent_cash_completed CHECK ((status = 'completed') = (entry_id IS NOT NULL AND completed_at IS NOT NULL)),
  CONSTRAINT agent_cash_failed    CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  -- A cash-in costs the customer nothing (ADR-019 §2).
  CONSTRAINT agent_cash_in_free   CHECK (kind <> 'cash_in' OR fee_minor = 0),
  CONSTRAINT agent_cash_code      CHECK (agent_code ~ '^FA[0-9]{6}$')
);
CREATE INDEX IF NOT EXISTS agent_cash_user_idx ON agent_cash (user_id, created_at DESC);

-- The single source for outbound limits (ADR-010), now with cash-outs. What
-- leaves the wallet is the amount *and* the fee; pending counts, as it does for
-- merchant payments, so two cash-outs at once cannot both squeeze under a limit
-- only one fits.
CREATE OR REPLACE VIEW outbound_usd AS
  SELECT 'payment'::text AS source, p.id, p.from_user_id AS user_id,
         p.to_user_id AS counterparty_id, p.usd_minor, p.created_at
  FROM payments p WHERE p.status IN ('pending', 'settled')

  UNION ALL
  SELECT 'transfer'::text, t.id, t.user_id, t.counterparty_id, t.usd_minor, t.created_at
  FROM transfers t WHERE t.status IN ('initiated', 'processing', 'settled')

  UNION ALL
  SELECT 'bill'::text, b.id, b.user_id, b.counterparty_id, b.usd_minor, b.created_at
  FROM bills b WHERE b.status = 'paid'

  UNION ALL
  SELECT 'topup'::text, tu.id, tu.user_id, tu.counterparty_id, tu.usd_minor, tu.created_at
  FROM topups tu WHERE tu.status IN ('pending', 'completed')

  UNION ALL
  SELECT 'donation'::text, d.id, d.user_id, d.counterparty_id, d.usd_minor, d.created_at
  FROM donations d WHERE d.status IN ('pending', 'completed')

  UNION ALL
  SELECT 'voucher'::text, v.id, v.buyer_user_id, NULL::uuid, v.usd_minor, v.created_at
  FROM vouchers v WHERE v.status IN ('issued', 'redeemed')

  UNION ALL
  SELECT 'remittance'::text, r.id, r.user_id, r.counterparty_id, r.usd_minor, r.created_at
  FROM remittances r
  WHERE r.status IN ('funded', 'compliance_hold', 'processing', 'delivered')

  UNION ALL
  SELECT 'merchant'::text, mp.id, mp.user_id, mp.counterparty_id, mp.usd_minor, mp.created_at
  FROM merchant_payments mp WHERE mp.status IN ('pending', 'completed')

  UNION ALL
  SELECT 'agent_cash_out'::text, ac.id, ac.user_id, ac.agent_id, ac.usd_minor, ac.created_at
  FROM agent_cash ac WHERE ac.kind = 'cash_out' AND ac.status IN ('pending', 'completed');

-- And a receipt, like every other movement in the feed: the sixth widening of
-- this constraint, in the same change as the TypeScript union
-- (`receipts/__tests__/subject-kinds.int.spec.ts` compares the two).
ALTER TABLE receipts DROP CONSTRAINT IF EXISTS receipts_subject_kind_check;

ALTER TABLE receipts ADD CONSTRAINT receipts_subject_kind_check
  CHECK (subject_kind IN (
    'payment', 'transfer', 'link_payment', 'bill', 'topup', 'donation', 'remittance',
    'merchant_payment', 'merchant_refund', 'merchant_withdrawal', 'card', 'agent_cash'
  ));
