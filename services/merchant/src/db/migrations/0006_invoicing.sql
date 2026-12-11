-- P6.5 — invoicing: invoices, their lines, the payments against them, a
-- timeline, reusable templates, and per-business numbering.
--
-- ## Money lives in the ledger; an invoice is a promise and a tally
--
-- An invoice moves no money. It is paid by **payments** (ADR-015): a customer
-- opens the hosted invoice, pays some or all of what is due through a checkout
-- session whose source is `invoice`, and that payment posts S21 or S22 like any
-- other. What this schema adds is the bill — the lines, the tax, the due date —
-- and the running total of what has been paid against it. A business may also
-- record a payment it received another way (cash, a bank transfer); that row
-- says so, and moves nothing.
--
-- ## Every amount is computed, stored, and checked
--
-- A line's subtotal is round_half_up(unit × quantity), its tax
-- round_half_up(subtotal × rate); the invoice's totals are sums of its lines.
-- They are stored, not recomputed on every read, so the number a customer was
-- shown is the number on file — and the CHECKs below make "a total that is not
-- subtotal plus tax" unrepresentable rather than merely unlikely.

DO $$ BEGIN CREATE TYPE merchant.invoice_status AS ENUM ('draft','open','partially_paid','paid','void'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE merchant.invoice_payment_kind AS ENUM ('finfusion','manual'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- --- Numbering ---------------------------------------------------------------------
--
-- INV-0001, INV-0002, … per business and mode, assigned when an invoice is sent:
-- a draft that is deleted leaves no gap, because it never had a number.
CREATE TABLE IF NOT EXISTS merchant.invoice_sequences (
  merchant_id  uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode         merchant.key_mode NOT NULL,
  last_number  integer NOT NULL DEFAULT 0,
  PRIMARY KEY (merchant_id, mode),
  CONSTRAINT invoice_sequence_positive CHECK (last_number >= 0)
);

-- --- Templates ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.invoice_templates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id      uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  name             text NOT NULL,
  asset            text NOT NULL,
  items            jsonb NOT NULL DEFAULT '[]',
  notes            text,
  footer           text,
  tax_label        text,
  merchant_tax_id  text,
  due_in_days      integer,
  allow_partial    boolean NOT NULL DEFAULT false,
  auto_reminders   boolean NOT NULL DEFAULT true,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT template_name      CHECK (char_length(name) BETWEEN 1 AND 80),
  CONSTRAINT template_items     CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 100),
  CONSTRAINT template_notes     CHECK (notes IS NULL OR char_length(notes) <= 2000),
  CONSTRAINT template_footer    CHECK (footer IS NULL OR char_length(footer) <= 500),
  CONSTRAINT template_tax_label CHECK (tax_label IS NULL OR char_length(tax_label) BETWEEN 1 AND 30),
  CONSTRAINT template_tax_id    CHECK (merchant_tax_id IS NULL OR char_length(merchant_tax_id) BETWEEN 1 AND 40),
  CONSTRAINT template_due       CHECK (due_in_days IS NULL OR due_in_days BETWEEN 0 AND 365)
);
CREATE UNIQUE INDEX IF NOT EXISTS invoice_templates_name_uq ON merchant.invoice_templates (merchant_id, lower(name));

-- --- Invoices --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.invoices (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id            uuid NOT NULL REFERENCES merchant.merchants(id) ON DELETE CASCADE,
  mode                   merchant.key_mode NOT NULL,
  number                 text,
  status                 merchant.invoice_status NOT NULL DEFAULT 'draft',
  customer_id            uuid NOT NULL REFERENCES merchant.customers(id),
  template_id            uuid REFERENCES merchant.invoice_templates(id) ON DELETE SET NULL,
  asset                  text NOT NULL,
  subtotal_minor         bigint NOT NULL DEFAULT 0,
  tax_minor              bigint NOT NULL DEFAULT 0,
  total_minor            bigint NOT NULL DEFAULT 0,
  amount_paid_minor      bigint NOT NULL DEFAULT 0,
  tax_label              text,
  merchant_tax_id        text,
  notes                  text,
  footer                 text,
  allow_partial          boolean NOT NULL DEFAULT false,
  auto_reminders         boolean NOT NULL DEFAULT true,
  due_at                 timestamptz NOT NULL,
  public_token           text,
  bill_to_name           text,
  bill_to_email          text,
  sent_at                timestamptz,
  viewed_at              timestamptz,
  paid_at                timestamptz,
  overdue_at             timestamptz,
  voided_at              timestamptz,
  void_reason            text,
  reminders_sent         integer[] NOT NULL DEFAULT '{}',
  last_reminder_at       timestamptz,
  -- When the schedule next has something to say. Stored, not derived in the
  -- job's query, so the job reads only invoices with work to do: an invoice
  -- whose reminders are all sent and which is already marked overdue never
  -- matches again, however long it stays unpaid.
  next_reminder_at       timestamptz,
  created_by_kind        text NOT NULL,
  created_by             uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT invoice_totals        CHECK (total_minor = subtotal_minor + tax_minor),
  CONSTRAINT invoice_amounts       CHECK (subtotal_minor >= 0 AND tax_minor >= 0 AND amount_paid_minor >= 0),
  -- A draft has no number, token or send time; anything past draft has all three.
  CONSTRAINT invoice_sent_fields   CHECK ((status = 'draft') = (number IS NULL) AND (status = 'draft') = (public_token IS NULL) AND (status = 'draft') = (sent_at IS NULL)),
  CONSTRAINT invoice_paid_when     CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CONSTRAINT invoice_paid_amount   CHECK (status <> 'paid' OR amount_paid_minor >= total_minor),
  CONSTRAINT invoice_partial       CHECK (status <> 'partially_paid' OR (amount_paid_minor > 0 AND amount_paid_minor < total_minor)),
  CONSTRAINT invoice_void_when     CHECK ((status = 'void') = (voided_at IS NOT NULL)),
  CONSTRAINT invoice_number_fmt    CHECK (number IS NULL OR number ~ '^INV-[0-9]{4,}$'),
  CONSTRAINT invoice_token_fmt     CHECK (public_token IS NULL OR public_token ~ '^[A-Za-z0-9]{24}$'),
  CONSTRAINT invoice_notes         CHECK (notes IS NULL OR char_length(notes) <= 2000),
  CONSTRAINT invoice_footer        CHECK (footer IS NULL OR char_length(footer) <= 500),
  CONSTRAINT invoice_tax_label     CHECK (tax_label IS NULL OR char_length(tax_label) BETWEEN 1 AND 30),
  CONSTRAINT invoice_tax_id        CHECK (merchant_tax_id IS NULL OR char_length(merchant_tax_id) BETWEEN 1 AND 40),
  CONSTRAINT invoice_void_reason   CHECK (void_reason IS NULL OR char_length(void_reason) <= 300),
  CONSTRAINT invoice_creator       CHECK (created_by_kind IN ('user', 'api_key'))
);
CREATE UNIQUE INDEX IF NOT EXISTS invoices_number_uq ON merchant.invoices (merchant_id, mode, number) WHERE number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS invoices_token_uq ON merchant.invoices (public_token) WHERE public_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoices_merchant_idx ON merchant.invoices (merchant_id, mode, created_at DESC);
CREATE INDEX IF NOT EXISTS invoices_customer_idx ON merchant.invoices (customer_id, created_at DESC);
-- What the schedule walks: owed invoices with a reminder due, or not yet marked overdue.
CREATE INDEX IF NOT EXISTS invoices_reminder_idx ON merchant.invoices (next_reminder_at) WHERE status IN ('open', 'partially_paid') AND next_reminder_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoices_overdue_idx ON merchant.invoices (due_at) WHERE status IN ('open', 'partially_paid') AND overdue_at IS NULL;

-- --- Lines -------------------------------------------------------------------------------
--
-- Quantity in thousandths, so "1.5 hours" is exact; tax as basis points, so
-- "17%" and "16.5%" are exact. Both are integers for the same reason amounts are.
CREATE TABLE IF NOT EXISTS merchant.invoice_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id         uuid NOT NULL REFERENCES merchant.invoices(id) ON DELETE CASCADE,
  position           integer NOT NULL,
  description        text NOT NULL,
  quantity_milli     bigint NOT NULL,
  unit_amount_minor  bigint NOT NULL,
  tax_rate_bps       integer NOT NULL DEFAULT 0,
  subtotal_minor     bigint NOT NULL,
  tax_minor          bigint NOT NULL,

  CONSTRAINT item_description CHECK (char_length(description) BETWEEN 1 AND 200),
  CONSTRAINT item_quantity    CHECK (quantity_milli > 0 AND quantity_milli <= 100000000),
  CONSTRAINT item_unit        CHECK (unit_amount_minor > 0),
  CONSTRAINT item_tax_rate    CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  CONSTRAINT item_amounts     CHECK (subtotal_minor > 0 AND tax_minor >= 0),
  CONSTRAINT item_position    CHECK (position >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS invoice_items_position_uq ON merchant.invoice_items (invoice_id, position);

-- --- Payments against an invoice ----------------------------------------------------------
--
-- `finfusion` rows point at the payment that moved the money; `manual` rows are
-- the business's own record of money that reached it some other way.
CREATE TABLE IF NOT EXISTS merchant.invoice_payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id    uuid NOT NULL REFERENCES merchant.invoices(id) ON DELETE CASCADE,
  kind          merchant.invoice_payment_kind NOT NULL,
  payment_id    uuid REFERENCES merchant.payments(id),
  amount_minor  bigint NOT NULL,
  method        text,
  reference     text,
  note          text,
  paid_at       timestamptz NOT NULL,
  recorded_by   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT invoice_payment_amount CHECK (amount_minor > 0),
  CONSTRAINT invoice_payment_link   CHECK ((kind = 'finfusion') = (payment_id IS NOT NULL)),
  CONSTRAINT invoice_payment_method CHECK (kind = 'finfusion' OR method IN ('cash', 'bank_transfer', 'cheque', 'other')),
  CONSTRAINT invoice_payment_ref    CHECK (reference IS NULL OR char_length(reference) <= 100),
  CONSTRAINT invoice_payment_note   CHECK (note IS NULL OR char_length(note) <= 300)
);
CREATE UNIQUE INDEX IF NOT EXISTS invoice_payments_payment_uq ON merchant.invoice_payments (payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoice_payments_invoice_idx ON merchant.invoice_payments (invoice_id, paid_at);

-- --- Timeline -------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant.invoice_activity (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id  uuid NOT NULL REFERENCES merchant.invoices(id) ON DELETE CASCADE,
  type        text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}',
  actor_kind  text NOT NULL,
  actor_id    uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT activity_type  CHECK (type ~ '^[a-z_]+$'),
  CONSTRAINT activity_actor CHECK (actor_kind IN ('user', 'api_key', 'customer', 'system'))
);
CREATE INDEX IF NOT EXISTS invoice_activity_idx ON merchant.invoice_activity (invoice_id, created_at);

-- --- A payment knows which invoice it paid ------------------------------------------------
ALTER TABLE merchant.payments ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES merchant.invoices(id);
CREATE INDEX IF NOT EXISTS payments_invoice_idx ON merchant.payments (invoice_id) WHERE invoice_id IS NOT NULL;
