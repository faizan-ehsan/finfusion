-- Payees abroad, kept so they need not be retyped (screen 45).
--
-- ## Why this is here and not in P4.10 with the screen
--
-- Screen 45 — `/remit/recipients`, "manage payees abroad… Data: `recipients`…
-- **reused in quotes**" — has no backend without it, and the precedent in this
-- phase is unambiguous: `saved_billers` shipped with P4.3's bills and
-- `saved_numbers` with P4.5's top-ups, both alongside the *service* chunk
-- rather than the screen that renders them. `saved_numbers` is not even in
-- M04's table list; it was built because the screen needed it.
--
-- P4.6 shipped remittance without it, which would have left P4.10 building a
-- screen against nothing. Found in the P4.6 audit by reading the screen spec
-- rather than the module doc — the module doc's table list omits this one, and
-- omitted `saved_numbers` too.
--
-- ## An IBAN is not a phone number is not a wallet handle
--
-- One `detail` column, like `remittances` has, and for the same reason: exactly
-- one is meaningful per row and which one is decided by `delivery`. Three
-- nullable columns would let a row claim an IBAN for a cash pickup.
--
-- The corridor is stored because a recipient is only usable on the corridor
-- they were created for — a Pakistani bank account is not a payout target on
-- GB-NG, and offering it there would produce a quote that cannot be delivered.

CREATE TABLE IF NOT EXISTS remittance_recipients (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  corridor_id  text NOT NULL,
  delivery     delivery_method NOT NULL,
  -- What a person calls them. Shown in the picker; also what the compliance
  -- screen reads, which is why it is snapshotted onto every transfer.
  nickname     text NOT NULL,
  full_name    text NOT NULL,
  detail       text NOT NULL,
  -- Optional, and only meaningful for bank delivery.
  bank_name    text,
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT recipients_nickname_len CHECK (char_length(nickname) BETWEEN 1 AND 40)
);

-- One entry per destination per person. Saving the same IBAN twice under two
-- nicknames gives a picker two rows that pay the same account, which is how a
-- sender ends up unsure which one they used last time.
CREATE UNIQUE INDEX IF NOT EXISTS remittance_recipients_uq
  ON remittance_recipients (user_id, corridor_id, delivery, detail);

-- The picker's query: mine, most recently used first, never-used last.
CREATE INDEX IF NOT EXISTS remittance_recipients_user_idx
  ON remittance_recipients (user_id, last_used_at DESC NULLS LAST);

-- Which saved payee a transfer went to, when it went to one. Nullable because a
-- one-off send is legitimate and must not be forced through the address book.
--
-- ON DELETE SET NULL, not CASCADE: forgetting a payee must never delete the
-- record of money already sent to them.
ALTER TABLE remittances
  ADD COLUMN IF NOT EXISTS recipient_id uuid REFERENCES remittance_recipients(id) ON DELETE SET NULL;
