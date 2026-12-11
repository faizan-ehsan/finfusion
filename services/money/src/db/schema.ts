import {
  pgSchema,
  uuid,
  text,
  boolean,
  integer,
  numeric,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/**
 * Money Core schema. Append-only double-entry ledger + wallets + FX.
 * Amounts are integer MINOR units stored as NUMERIC(38,0) — never floats.
 */
export const money = pgSchema('money');

export const assetType = money.enum('asset_type', ['fiat', 'crypto']);
export const entryStatus = money.enum('entry_status', ['posted']);
export const walletStatus = money.enum('wallet_status', ['open', 'closed']);
export const alertDirection = money.enum('alert_direction', ['above', 'below']);

/** Registry of every tradable/holdable asset and its minor-unit scale. */
export const assets = money.table('assets', {
  code: text('code').primaryKey(), // 'USD', 'BTC', ...
  name: text('name').notNull(),
  type: assetType('type').notNull(),
  scale: integer('scale').notNull(), // minor-unit decimals (USD 2, BTC 8)
  symbol: text('symbol').notNull(),
  chain: text('chain'), // for crypto (M09)
  /**
   * Tier-limit reference (M02 §4). Names the limit family this asset belongs
   * to; the tier resolver keys off it when transfer limits arrive in M03.
   */
  limitGroup: text('limit_group').notNull().default('fiat_local'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Ledger accounts (auto-registered on first posting). Code format: TYPE:OWNER:ASSET[:SUB]. */
export const accounts = money.table(
  'accounts',
  {
    code: text('code').primaryKey(),
    type: text('type').notNull(), // ASSET | LIABILITY | INCOME | EXPENSE | EQUITY
    ownerRef: text('owner_ref'), // user/merchant/system reference
    asset: text('asset')
      .notNull()
      .references(() => assets.code),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ ownerIdx: index('accounts_owner_idx').on(t.ownerRef) }),
);

/** Append-only journal entries. One entry = one atomic value movement. */
export const journalEntries = money.table(
  'journal_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: text('type').notNull(), // demo_funding | p2p_transfer | fx_convert | fee | hold | release | ...
    idempotencyKey: text('idempotency_key').notNull(),
    status: entryStatus('status').notNull().default('posted'),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('journal_idem_uq').on(t.idempotencyKey),
    typeIdx: index('journal_type_idx').on(t.type),
    createdIdx: index('journal_created_idx').on(t.createdAt),
  }),
);

/** Individual debit/credit legs. amount_minor is ALWAYS positive; direction says which side. */
export const postings = money.table(
  'postings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entryId: uuid('entry_id')
      .notNull()
      .references(() => journalEntries.id),
    accountCode: text('account_code')
      .notNull()
      .references(() => accounts.code),
    asset: text('asset')
      .notNull()
      .references(() => assets.code),
    direction: text('direction').notNull(), // 'DR' | 'CR'
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    accountIdx: index('postings_account_idx').on(t.accountCode),
    entryIdx: index('postings_entry_idx').on(t.entryId),
    assetIdx: index('postings_asset_idx').on(t.asset),
  }),
);

/** User wallets — lifecycle + primary flag only. Balances are ledger projections. */
export const wallets = money.table(
  'wallets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    asset: text('asset')
      .notNull()
      .references(() => assets.code),
    status: walletStatus('status').notNull().default('open'),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userAssetUq: uniqueIndex('wallets_user_asset_uq').on(t.userId, t.asset),
    userIdx: index('wallets_user_idx').on(t.userId),
  }),
);

/** FX quotes with a hard TTL; convert must reference an unexpired quote. */
export const fxQuotes = money.table(
  'fx_quotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    fromAsset: text('from_asset').notNull(),
    toAsset: text('to_asset').notNull(),
    fromAmountMinor: numeric('from_amount_minor', { precision: 38, scale: 0 }).notNull(),
    toAmountMinor: numeric('to_amount_minor', { precision: 38, scale: 0 }).notNull(),
    feeMinor: numeric('fee_minor', { precision: 38, scale: 0 }).notNull(),
    rate: text('rate').notNull(), // decimal string for display
    spreadBps: integer('spread_bps').notNull(),
    used: boolean('used').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ userIdx: index('fx_quotes_user_idx').on(t.userId) }),
);

/** Rate alerts: notify when pair crosses a threshold. */
export const fxAlerts = money.table(
  'fx_alerts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    fromAsset: text('from_asset').notNull(),
    toAsset: text('to_asset').notNull(),
    direction: alertDirection('direction').notNull(),
    thresholdRate: text('threshold_rate').notNull(), // decimal string
    active: boolean('active').notNull().default(true),
    lastFiredAt: timestamp('last_fired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ userIdx: index('fx_alerts_user_idx').on(t.userId) }),
);

/** Auto-convert rules: when rate crosses threshold, convert a fixed amount. */
export const fxAutoRules = money.table(
  'fx_auto_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    fromAsset: text('from_asset').notNull(),
    toAsset: text('to_asset').notNull(),
    direction: alertDirection('direction').notNull(),
    thresholdRate: text('threshold_rate').notNull(),
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ userIdx: index('fx_rules_user_idx').on(t.userId) }),
);

/**
 * Transactional outbox for domain events. Written inside the same transaction
 * as the state change, then drained by `OutboxRelay` (see events/outbox.relay.ts).
 * `attempts` / `lastError` make a stuck row visible instead of silent.
 */
export const outbox = money.table(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topic: text('topic').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => ({ pendingIdx: index('outbox_pending_idx').on(t.publishedAt, t.createdAt) }),
);

export const schema = {
  assets,
  accounts,
  journalEntries,
  postings,
  wallets,
  fxQuotes,
  fxAlerts,
  fxAutoRules,
  outbox,
};
