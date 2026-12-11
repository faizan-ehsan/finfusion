-- Phase 6 audit — what a payment has returned can never exceed what was paid.
--
-- A payment returns money two ways: refunds (`refunded_minor`, P6.3) and lost
-- disputes (`disputed_minor`, P6.8). Each had its own guard — `payments_refunded`
-- holds refunds within the amount, and the services compute what is left as
-- `amount − refunded − disputed` under a row lock — but nothing in the database
-- held the **sum**. A refund and a lost dispute that each passed their own check
-- could together return more than was ever paid, and only the application stood
-- in the way. Card-issuing holds the same rule for captures with a trigger
-- (`assert_returns_within_capture`, P5.5); here both columns are on one row, so
-- a CHECK is enough.
--
-- Checked against the development database before it was written: 0 of 46 766
-- payments violate it, so the constraint is added validated.

DO $$ BEGIN
  ALTER TABLE merchant.payments
    ADD CONSTRAINT payments_returns_within_amount
    CHECK (disputed_minor >= 0 AND refunded_minor + disputed_minor <= amount_minor);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
