-- Budgeting analytics: categories, categorised movements, budgets (M04 §4, screen 17).
--
-- ## `transaction_categories` denormalises the movement, and that is the design
--
-- M04 §Data describes `transaction_categories(tx_id, category, source)` — three
-- columns pointing at the activity feed. That shape cannot answer any of the
-- questions screen 17 asks without joining the feed, and the feed is a **view**:
-- a `UNION ALL` over payments, transfers, link payments, bills, top-ups,
-- donations, vouchers and remittances, computed per user, per request. "Spend by
-- category over six months" against that is eight scans and a sort, on every
-- render of the donut.
--
-- So the row carries the facts it needs to aggregate alone: amount, asset,
-- direction, counterparty, occurred_at. That is M04 §Scalability's "analytics
-- precomputed" — and the precomputation that matters is not the summing, it is
-- the classification, which happens once when a movement settles.
--
-- Denormalising is normally how two sources of truth start disagreeing, and the
-- reason it is safe here is specific rather than optimistic: **these are settled
-- facts, not balances.** A payment that has moved 12.40 has moved 12.40 forever.
-- Contrast `savings_pockets`, which deliberately stores no balance because a
-- balance is a live number the ledger owns. Nothing here is live.
--
-- ## The key is (user_id, tx_kind, tx_id), not tx_id
--
-- The feed's ids come from source tables, and two of its rows reuse one id: a
-- voucher appears as `purchase` and as `redeem`, both carrying `vouchers.id`.
-- Usually those are two different people, but a user who redeems a voucher they
-- bought sees both rows — and keyed on `tx_id` alone, recategorising one would
-- silently recategorise the other.
--
-- `user_id` is in the key for a second reason: a remittance appears in the
-- sender's feed and the recipient's, and they are entitled to categorise the
-- same movement differently. It is "money sent to family" to one and "money
-- received" to the other.

-- --------------------------------------------------------------------------
-- Categories
-- --------------------------------------------------------------------------

/*
 * Seeded rows rather than a TypeScript union, unlike the biller, operator and
 * corridor catalogues.
 *
 * Those three are code because each needs an *engine* behind it — a catalogue
 * row with no pricing logic is a route the UI offers and the service cannot
 * serve (migrations 0008, 0012, 0015 record that reasoning). A spend category
 * needs no engine. It is a label, a colour and a sort order, and a user will
 * eventually want to add their own, which is a row and not a deployment.
 *
 * `is_spending` is the column that keeps the donut honest. Moving money into
 * savings, or between your own accounts, is not spending — the money is still
 * yours. Counting it would tell somebody they spent 500 this month on "savings",
 * which is the same error ADR-010 refuses when it declines to count a savings
 * deposit against an outbound limit.
 */
CREATE TABLE IF NOT EXISTS categories (
  slug        text PRIMARY KEY,
  label_en    text NOT NULL,
  label_ur    text NOT NULL,
  -- Grouping for the donut's colour ramp and for "essentials vs discretionary".
  parent      text REFERENCES categories(slug),
  -- Counts toward "money spent". False for savings, self-transfers and income.
  is_spending boolean NOT NULL DEFAULT true,
  -- Money arriving. A category is one or the other; `salary` is not spending and
  -- `groceries` is not income, and a row claiming both would be double-counted
  -- by the cashflow query.
  is_income   boolean NOT NULL DEFAULT false,
  sort_order  integer NOT NULL DEFAULT 100,
  -- Seeded rows cannot be deleted by a user; their own additions can.
  is_system   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT categories_not_both CHECK (NOT (is_spending AND is_income))
);

/*
 * The seed.
 *
 * Chosen to cover what this platform can actually produce rather than to mirror
 * a personal-finance app's full taxonomy: every bill category the biller
 * catalogue offers, the three non-bill outflows (top-ups, donations, vouchers),
 * remittance, person-to-person, and the two that must exist to keep the donut
 * truthful — `savings` and `transfer`, both non-spending.
 *
 * `uncategorised` is a real row and not a NULL, because "we could not tell"
 * is a thing the donut has to be able to show. A NULL would either be dropped
 * from the chart — quietly making the total wrong — or need special-casing in
 * every query.
 */
INSERT INTO categories (slug, label_en, label_ur, parent, is_spending, is_income, sort_order) VALUES
  ('bills',         'Bills & utilities', 'بل اور یوٹیلیٹیز',  NULL,    true,  false, 10),
  ('electricity',   'Electricity',       'بجلی',              'bills', true,  false, 11),
  ('gas',           'Gas',               'گیس',               'bills', true,  false, 12),
  ('water',         'Water',             'پانی',              'bills', true,  false, 13),
  ('telecom',       'Phone & mobile',    'فون اور موبائل',    'bills', true,  false, 14),
  ('internet',      'Internet',          'انٹرنیٹ',           'bills', true,  false, 15),
  ('tv',            'TV & streaming',    'ٹی وی',             'bills', true,  false, 16),
  ('education',     'Education',         'تعلیم',             NULL,    true,  false, 20),
  ('government',    'Government & tax',  'سرکاری اور ٹیکس',   NULL,    true,  false, 21),
  ('insurance',     'Insurance',         'انشورنس',           NULL,    true,  false, 22),
  ('charity',       'Charity',           'خیرات',             NULL,    true,  false, 30),
  ('gifts',         'Gifts & vouchers',  'تحائف',             NULL,    true,  false, 31),
  ('family',        'Family support',    'خاندانی معاونت',    NULL,    true,  false, 32),
  ('people',        'People',            'لوگ',               NULL,    true,  false, 33),
  ('shopping',      'Shopping',          'خریداری',           NULL,    true,  false, 40),
  ('uncategorised', 'Uncategorised',     'غیر متعین',         NULL,    true,  false, 900)
ON CONFLICT (slug) DO NOTHING;

-- Not spending: the money is still the user's.
INSERT INTO categories (slug, label_en, label_ur, parent, is_spending, is_income, sort_order) VALUES
  ('savings',  'Savings',      'بچت',              NULL, false, false, 50),
  ('transfer', 'Transfers',    'منتقلی',           NULL, false, false, 51)
ON CONFLICT (slug) DO NOTHING;

-- Income.
INSERT INTO categories (slug, label_en, label_ur, parent, is_spending, is_income, sort_order) VALUES
  ('received', 'Money received', 'موصول رقم',    NULL, false, true, 60),
  ('refund',   'Refunds',        'واپسی',        NULL, false, true, 61),
  ('profit',   'Savings profit', 'بچت منافع',    NULL, false, true, 62)
ON CONFLICT (slug) DO NOTHING;

-- --------------------------------------------------------------------------
-- Categorised movements
-- --------------------------------------------------------------------------

DO $$ BEGIN
  -- Where the category came from. `model` exists now, unused, so that M12's ML
  -- categoriser is a code change rather than a migration on a table that will
  -- by then be large.
  CREATE TYPE category_source AS ENUM ('rule', 'manual', 'model');
EXCEPTION WHEN duplicate_object THEN null; END $$;

CREATE TABLE IF NOT EXISTS transaction_categories (
  user_id     uuid NOT NULL,
  -- Matches `ActivityKind`. Part of the key because the feed reuses source-table
  -- ids across kinds — see the note at the top of this file.
  tx_kind     text NOT NULL,
  tx_id       uuid NOT NULL,

  category    text NOT NULL REFERENCES categories(slug),
  source      category_source NOT NULL DEFAULT 'rule',
  -- 0..1. The rule categoriser reports how sure it is, and M12's model will use
  -- the same field; a low-confidence row is what screen 17's "review these"
  -- prompt is built from.
  confidence  numeric(4,3) NOT NULL DEFAULT 1.000 CHECK (confidence >= 0 AND confidence <= 1),
  -- Why, in words. Not for the UI — for the person debugging a wrong category
  -- six months from now, who otherwise has only a slug to go on.
  reason      text,

  -- --- Denormalised movement facts, for aggregation without the feed --------
  direction   text NOT NULL CHECK (direction IN ('in', 'out')),
  asset       text NOT NULL,
  amount_minor numeric(38,0) NOT NULL CHECK (amount_minor >= 0),
  -- Value in USD minor units at the time, so a single query can total a
  -- multi-currency month. The same device `payments.outbound_usd` uses, and for
  -- the same reason: summing across assets is otherwise meaningless.
  usd_minor   numeric(38,0) NOT NULL DEFAULT 0 CHECK (usd_minor >= 0),
  -- Who the money went to or came from, as displayed. This is the merchant
  -- breakdown screen 17 asks for; there are no merchants in M04, so the
  -- counterparty is the honest stand-in until M08's card acquiring exists.
  counterparty text,
  occurred_at timestamptz NOT NULL,

  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (user_id, tx_kind, tx_id)
);

-- The shape of every insights query: one user, a date range, newest first.
CREATE INDEX IF NOT EXISTS transaction_categories_user_idx
  ON transaction_categories (user_id, occurred_at DESC);
-- Spend-by-category over a range, without touching rows of the wrong direction.
CREATE INDEX IF NOT EXISTS transaction_categories_spend_idx
  ON transaction_categories (user_id, direction, occurred_at DESC, category);
-- "Which of my movements did the rules guess at?" — screen 17's review prompt.
CREATE INDEX IF NOT EXISTS transaction_categories_review_idx
  ON transaction_categories (user_id, source, confidence) WHERE source = 'rule';

/*
 * A manual category is never overwritten by a re-run.
 *
 * Enforced in the trigger below rather than left to the service, because there
 * will be three writers before this feature is finished — the relay when a
 * movement settles, a backfill for movements that predate the feature, and
 * M12's model — and "remember not to clobber the user" is not a thing three
 * separate code paths reliably remember.
 *
 * The failure it prevents is quiet and infuriating: somebody corrects a
 * category, a job runs that night, and it is wrong again in the morning with
 * nothing to show why.
 */
CREATE OR REPLACE FUNCTION protect_manual_category() RETURNS trigger AS $$
BEGIN
  IF OLD.source = 'manual' AND NEW.source <> 'manual' THEN
    -- Not an error: an automatic writer re-running over a corrected row is
    -- normal and expected. It simply must not win.
    RETURN OLD;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS protect_manual_category_trg ON transaction_categories;
CREATE TRIGGER protect_manual_category_trg
  BEFORE UPDATE ON transaction_categories
  FOR EACH ROW EXECUTE FUNCTION protect_manual_category();

-- --------------------------------------------------------------------------
-- Budgets
-- --------------------------------------------------------------------------

/*
 * "Set budgets" — screen 17 and mobile screen 15.
 *
 * Neither P04 §API nor M04 §API mentions budgets; both screen specs do. Built
 * from the screens, because a screen naming a control the API cannot serve is a
 * gap that surfaces during UI work in P4.10 with no service behind it.
 *
 * Monthly only. A budget is a habit, and every product that offers weekly and
 * annual variants also offers a rollover question nobody has answered here.
 * `period` exists so adding one later is a value and not a migration.
 */
CREATE TABLE IF NOT EXISTS budgets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  category    text NOT NULL REFERENCES categories(slug),
  period      text NOT NULL DEFAULT 'monthly' CHECK (period IN ('monthly')),
  -- In the user's own asset, not USD: a budget is a number a person chose, and
  -- showing it back converted would be answering a question they did not ask.
  asset       text NOT NULL,
  amount_minor numeric(38,0) NOT NULL CHECK (amount_minor > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- One budget per category per period. Two would make "am I over budget?"
-- ambiguous, and the answer a user sees would depend on row order.
CREATE UNIQUE INDEX IF NOT EXISTS budgets_one_per_category_uq
  ON budgets (user_id, category, period);

/*
 * ## Not in `outbound_usd`, deliberately
 *
 * The same note `0020_savings.sql` carries. `transaction_categories` holds a
 * `usd_minor` column, and ADR-010's conformance test asks about exactly that —
 * so the absence has to be a stated decision rather than an oversight.
 *
 * This table is a *record of movements that already happened*, written after
 * they settled. Every one of them is already counted in `outbound_usd` through
 * the table it actually came from — payments, bills, transfers, remittances.
 * Adding it to the view would count every outbound movement in this platform
 * exactly twice, and halve everybody's effective limit.
 */
