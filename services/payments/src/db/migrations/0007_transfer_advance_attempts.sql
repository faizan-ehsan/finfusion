-- Bounded retries for the transfer state machine.
--
-- `advanceDue` picks every row whose `next_advance_at` has passed and calls
-- `advance` on it. When `advance` throws, the error is logged and the row is
-- left exactly as it was — `next_advance_at` still in the past — so the very
-- next tick selects it again, fails again, and logs again. Forever.
--
-- Two things go wrong, and the second is worse than the first. The obvious one
-- is a log line every few seconds per stuck row. The real one is that
-- `transfers_in_flight` is a gauge counting rows with a non-null
-- `next_advance_at`, and it is the signal for "the rail is stuck". A permanently
-- un-advanceable row holds that gauge above zero for good, so the alarm that
-- exists to tell an operator the rail has stopped is already ringing and can
-- never be trusted again.
--
-- A poisoned row also occupies one of the 50 slots in every batch, so enough of
-- them starve the transfers that could have moved.
--
-- Counting attempts lets the machine back off and eventually park the row:
-- `next_advance_at` goes null, the gauge falls to zero, and a human looks at a
-- row that is genuinely stuck instead of at a permanently red dashboard.
ALTER TABLE payments.transfers
  ADD COLUMN IF NOT EXISTS advance_attempts INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN payments.transfers.advance_attempts IS
  'Consecutive failed advance() attempts. Reset to 0 on any successful advance.';
