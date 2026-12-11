import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const cards_ = pgSchema('cards');

// --- Enums -------------------------------------------------------------------

/**
 * `disposable` is single-use: it authorizes once and closes itself. `virtual` is
 * an ordinary reusable card. `physical` is a virtual card that has also been
 * ordered as plastic — the plastic does not change how it authorizes, which is
 * why it is a card *type* and not a separate entity.
 */
export const cardType = cards_.enum('card_type', ['virtual', 'disposable', 'physical']);

/**
 * `frozen` is reversible and user-driven; `closed` is terminal. They are
 * separate values rather than a boolean because a closed card must never be
 * unfreezable, and a status enum is the cheapest place to make that true.
 */
export const cardStatus = cards_.enum('card_status', ['active', 'frozen', 'closed', 'expired']);

export const cardScheme = cards_.enum('card_scheme', ['visa', 'mastercard']);

/** How the card was presented. Controls are per-channel, so this drives them. */
export const authChannel = cards_.enum('auth_channel', ['online', 'pos', 'atm', 'contactless']);

/**
 * The authorization lifecycle, as a state machine with no stub states.
 *
 * `pending_3ds` is a real state, not a flag on `approved`: money is not held
 * until the challenge passes, and a challenge can expire. Modelling it as
 * "approved but waiting" would mean an approved authorization with no hold,
 * which is the one thing the reconciliation must never see.
 */
export const authStatus = cards_.enum('auth_status', [
  'pending_3ds',
  'approved',
  'declined',
  'captured',
  'partially_captured',
  'voided',
  'expired',
  'reversed',
]);

export const orderStatus = cards_.enum('physical_order_status', [
  'ordered',
  'printed',
  'shipped',
  'delivered',
  'cancelled',
]);

/**
 * `denied` — the cardholder said "not me". `superseded` — replaced by a fresh
 * challenge from `POST /3ds/challenge`. Both added in P5.11 (migration 0004).
 */
export const threeDsStatus = cards_.enum('three_ds_status', [
  'issued',
  'verified',
  'failed',
  'expired',
  'denied',
  'superseded',
]);

/** Apple Pay / Google Pay, mocked at the adapter. Migration 0004. */
export const walletProvider = cards_.enum('wallet_provider', ['apple_pay', 'google_pay']);
export const walletTokenStatus = cards_.enum('wallet_token_status', ['active', 'removed']);

/** Which window a limit counts over. MCC limits are per-month by convention. */
export const limitWindow = cards_.enum('limit_window', ['daily', 'monthly']);

// --- Cards -------------------------------------------------------------------

export const cards = cards_.table(
  'cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    type: cardType('type').notNull(),
    scheme: cardScheme('scheme').notNull(),
    status: cardStatus('status').notNull().default('active'),

    /** The card's own currency. Authorizations are only ever in this asset. */
    asset: text('asset').notNull(),

    /**
     * Denormalised for display so listing cards never touches the vault.
     *
     * The whole point of the vault module is that the PAN has exactly one reader.
     * A card list that had to decrypt to show "•••• 4242" would give every list
     * query a reason to hold plaintext, which is how a vault stops being one.
     */
    last4: text('last4').notNull(),
    expMonth: integer('exp_month').notNull(),
    expYear: integer('exp_year').notNull(),

    /**
     * The network token — what a merchant and the network see instead of a PAN.
     *
     * Separate from the PAN and independently unique: tokenization's value is
     * that a leaked token cannot be used elsewhere and can be rotated without
     * reissuing the card.
     */
    networkToken: text('network_token').notNull(),

    /** Cosmetic only; the art is chosen at creation so a card looks stable. */
    artKey: text('art_key').notNull().default('graphite'),
    label: text('label'),

    /**
     * Merchant lock. A disposable card is usually locked to one merchant, but any
     * card may be — the lock is a control, not a type.
     */
    merchantLock: text('merchant_lock'),

    /** Set when a single-use card has spent its one authorization. */
    singleUseConsumedAt: timestamp('single_use_consumed_at', { withTimezone: true }),

    frozenAt: timestamp('frozen_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userIdx: index('cards_user_idx').on(t.userId, t.status),
    tokenUq: uniqueIndex('cards_token_uq').on(t.networkToken),
  }),
);

/**
 * The vault. One row per card, and the only place ciphertext lives.
 *
 * A separate table rather than columns on `cards` so that "who can read a PAN"
 * is a question about one relation instead of about every query that selects a
 * card. See ADR-012.
 */
export const cardVault = cards_.table('card_vault', {
  cardId: uuid('card_id')
    .primaryKey()
    .references(() => cards.id, { onDelete: 'cascade' }),

  /** AES-256-GCM. IV and auth tag are stored beside the ciphertext, per record. */
  encPan: text('enc_pan').notNull(),
  panIv: text('pan_iv').notNull(),
  panTag: text('pan_tag').notNull(),

  encCvv: text('enc_cvv').notNull(),
  cvvIv: text('cvv_iv').notNull(),
  cvvTag: text('cvv_tag').notNull(),

  /**
   * Which key version encrypted this row. Rotation is out of scope for M05, but
   * a vault with no way to say which key it used can never rotate at all — the
   * column costs nothing now and is the difference between "we can rotate" and
   * "we must re-issue every card".
   */
  keyVersion: integer('key_version').notNull().default(1),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** PIN, hashed. Never stored or logged in the clear, never returned by any route. */
export const cardPins = cards_.table('card_pins', {
  cardId: uuid('card_id')
    .primaryKey()
    .references(() => cards.id, { onDelete: 'cascade' }),
  hash: text('hash').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- Controls and limits -----------------------------------------------------

/**
 * Per-channel switches plus the country rule. One row per card, created with the
 * card so the authorization path never has to cope with "no controls row yet".
 */
export const cardControls = cards_.table('card_controls', {
  cardId: uuid('card_id')
    .primaryKey()
    .references(() => cards.id, { onDelete: 'cascade' }),
  online: boolean('online').notNull().default(true),
  pos: boolean('pos').notNull().default(true),
  atm: boolean('atm').notNull().default(false),
  contactless: boolean('contactless').notNull().default(true),

  /**
   * ATM defaults off and international defaults off; everything else defaults on.
   * A new card should be useful immediately for the things a new card is for,
   * and closed for the two channels that carry the most fraud on a card nobody
   * has used yet.
   */
  international: boolean('international').notNull().default(false),

  /** MCCs the user has explicitly blocked. Empty means "block nothing". */
  blockedMccs: jsonb('blocked_mccs').$type<string[]>().notNull().default([]),

  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Spend limits. `mcc` null means the limit applies to all spend in that window.
 *
 * Amounts are minor units held as `numeric` for the same reason every other
 * money column in this repository is: `bigint` in JavaScript is a foot-gun
 * across the driver boundary, and a float would be a correctness bug (ADR-006).
 *
 * There is no `used` column, deliberately. A stored counter is a second claim
 * about the authorizations table that can drift from it — which is exactly the
 * bug P4 spent a day on in `payout_batches`. Usage is computed from the
 * authorizations themselves; see `limits.service.ts`.
 */
export const cardLimits = cards_.table(
  'card_limits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    // Mapped onto the `period` column: `WINDOW` is reserved in Postgres. The
    // property keeps the domain word so nothing above this file has to know.
    window: limitWindow('period').notNull(),
    mcc: text('mcc'),
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // One limit per (card, window, mcc). `mcc` is nullable and NULLs do not
    // collide in a unique index, so the all-spend limit is disambiguated with a
    // coalesced expression in the migration rather than here.
    cardIdx: index('card_limits_card_idx').on(t.cardId),
  }),
);

// --- Authorization lifecycle -------------------------------------------------

export const authorizations = cards_.table(
  'authorizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull(),

    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),

    /** Running total actually captured. Never exceeds `amountMinor`. */
    capturedMinor: numeric('captured_minor', { precision: 38, scale: 0 }).notNull().default('0'),

    merchantName: text('merchant_name').notNull(),
    /** The network merchant id it was made at (migration 0005); null on older rows. */
    merchantId: text('merchant_id'),
    /** `merchant` for a charge on a card saved with the merchant — no 3DS. */
    initiatedBy: text('initiated_by').notNull().default('cardholder'),
    merchantCountry: text('merchant_country').notNull(),
    mcc: text('mcc').notNull(),
    channel: authChannel('channel').notNull(),

    status: authStatus('status').notNull(),

    /**
     * Why a decline happened, in words a cardholder can act on. Null unless
     * declined — the constraint in the migration enforces the pairing, because
     * "declined with no reason" is the support ticket this column exists to
     * prevent.
     */
    declineReason: text('decline_reason'),
    declineCode: text('decline_code'),

    /** The S16 hold. Null only while `pending_3ds` or `declined`. */
    holdEntryId: uuid('hold_entry_id'),
    /** The S18 release, once the residual is discharged. */
    releaseEntryId: uuid('release_entry_id'),

    expiresAt: timestamp('expires_at', { withTimezone: true }),

    /**
     * Failed attempts by the expiry job to release this hold, and the last
     * reason. Capped, so a hold that can never be released stops taking a batch
     * slot from ones that can — migration `0003_expiry_attempts.sql`.
     */
    releaseAttempts: integer('release_attempts').notNull().default(0),
    releaseError: text('release_error'),

    /** The wallet that presented the card, when one did (migration 0004). */
    wallet: walletProvider('wallet'),

    /** Set by the network simulator so a retry of the same purchase is one auth. */
    networkRef: text('network_ref').notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    cardIdx: index('authorizations_card_idx').on(t.cardId, t.status),
    userIdx: index('authorizations_user_idx').on(t.userId, t.createdAt),
    networkUq: uniqueIndex('authorizations_network_ref_uq').on(t.networkRef),
    // Limit windows scan by card and time, and only over live spend.
    windowIdx: index('authorizations_window_idx').on(t.cardId, t.createdAt),
  }),
);

export const captures = cards_.table(
  'captures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    authorizationId: uuid('authorization_id')
      .notNull()
      .references(() => authorizations.id, { onDelete: 'restrict' }),
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
    /** S17. Non-null always: a capture without an entry claims money moved. */
    entryId: uuid('entry_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ authIdx: index('captures_auth_idx').on(t.authorizationId) }),
);

export const refunds = cards_.table(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    captureId: uuid('capture_id')
      .notNull()
      .references(() => captures.id, { onDelete: 'restrict' }),
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
    reason: text('reason'),
    /** S19. */
    entryId: uuid('entry_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ captureIdx: index('refunds_capture_idx').on(t.captureId) }),
);

export const chargebacks = cards_.table(
  'chargebacks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    captureId: uuid('capture_id')
      .notNull()
      .references(() => captures.id, { onDelete: 'restrict' }),
    amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
    /** Card-network reason code, e.g. `10.4` (other fraud, card-absent). */
    reasonCode: text('reason_code').notNull(),
    reason: text('reason').notNull(),
    /** S20. */
    entryId: uuid('entry_id').notNull(),
    /** `cardholder` (at the issuer) or `acquirer` (a FinFusion merchant's lost dispute) — migration 0006. */
    initiatedBy: text('initiated_by').$type<'cardholder' | 'acquirer'>().notNull().default('cardholder'),
    /** S30: the merchant won, and the money went back to the network. */
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    reversalEntryId: uuid('reversal_entry_id'),
    reversalCollectedMinor: numeric('reversal_collected_minor', { precision: 38, scale: 0 }),
    reversalUncollectedMinor: numeric('reversal_uncollected_minor', { precision: 38, scale: 0 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ captureIdx: index('chargebacks_capture_idx').on(t.captureId) }),
);

// --- 3-D Secure --------------------------------------------------------------

export const threeDsChallenges = cards_.table(
  'three_ds_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    authorizationId: uuid('authorization_id')
      .notNull()
      .references(() => authorizations.id, { onDelete: 'cascade' }),
    /**
     * The one-time code, hashed. A challenge code is a credential for the
     * duration of the challenge, and a credential in plaintext in a database is
     * the same mistake whether it lives for five minutes or five years.
     */
    codeHash: text('code_hash').notNull(),
    status: threeDsStatus('status').notNull().default('issued'),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ authIdx: index('three_ds_auth_idx').on(t.authorizationId, t.status) }),
);

// --- Physical orders ---------------------------------------------------------

export const physicalOrders = cards_.table(
  'physical_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    status: orderStatus('status').notNull().default('ordered'),

    recipientName: text('recipient_name').notNull(),
    line1: text('line1').notNull(),
    line2: text('line2'),
    city: text('city').notNull(),
    postcode: text('postcode').notNull(),
    country: text('country').notNull(),

    trackingRef: text('tracking_ref').notNull(),
    /** When the simulator should advance to the next status. */
    nextAdvanceAt: timestamp('next_advance_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    cardIdx: index('physical_orders_card_idx').on(t.cardId),
    dueIdx: index('physical_orders_due_idx').on(t.status, t.nextAdvanceAt),
  }),
);

// --- Audit -------------------------------------------------------------------

/**
 * Append-only. Every card event lands here: created, frozen, revealed,
 * authorized, declined, captured, refunded, charged back, controls changed.
 *
 * Append-only is enforced by a trigger in the migration rather than by
 * convention, because an audit trail that can be edited is not one. P05
 * §Security says "audit every card event"; a table anyone can `UPDATE` would
 * satisfy the letter of that and none of its purpose.
 */
export const cardEvents = cards_.table(
  'card_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'restrict' }),
    userId: uuid('user_id').notNull(),
    kind: text('kind').notNull(),
    /** Never contains a PAN, a CVV or a PIN. See the vault module. */
    detail: jsonb('detail').notNull().default({}),
    actor: text('actor').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ cardIdx: index('card_events_card_idx').on(t.cardId, t.createdAt) }),
);

// --- Simulated acceptance side ----------------------------------------------

/**
 * Merchants the network simulator can present. Seeded, not user-created: they
 * exist so a demo purchase has a real MCC and country to evaluate controls
 * against, rather than accepting whatever string a caller sends.
 */
export const simMerchants = cards_.table('sim_merchants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  mcc: text('mcc').notNull(),
  country: text('country').notNull(),
  category: text('category').notNull(),
  /** Forces a decline, so the declined path is demonstrable on purpose. */
  alwaysDeclines: boolean('always_declines').notNull().default(false),
  /** Forces a 3DS challenge regardless of amount. */
  alwaysChallenges: boolean('always_challenges').notNull().default(false),
  /**
   * Set for a FinFusion merchant (M06, migration 0005): the merchant service's
   * id, whose network id is `ffm-<this>`. Null for the curated demo directory.
   */
  acquirerMerchantId: uuid('acquirer_merchant_id'),
});

// --- Outbox ------------------------------------------------------------------

export const outbox = cards_.table(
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
  (t) => ({ pendingIdx: index('cards_outbox_pending_idx').on(t.publishedAt, t.createdAt) }),
);

// --- Wallet tokens -----------------------------------------------------------

/**
 * A card provisioned into Apple Pay or Google Pay: a second credential for the
 * same card, resolved back to it at authorization. See migration 0004 and
 * `wallet/wallet-tokens.service.ts`.
 */
export const cardTokens = cards_.table(
  'card_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    wallet: walletProvider('wallet').notNull(),
    deviceName: text('device_name').notNull(),
    tokenRef: text('token_ref').notNull(),
    dpanLast4: text('dpan_last4').notNull(),
    status: walletTokenStatus('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
  },
  (t) => ({
    refUq: uniqueIndex('card_tokens_token_ref_key').on(t.tokenRef),
    cardIdx: index('card_tokens_card_idx').on(t.cardId, t.status),
  }),
);

// --- Idempotency -------------------------------------------------------------

/**
 * Remembered answers for the network's money routes. See migration
 * `0002_idempotency.sql` for why this stores a response rather than a column
 * on each money table, and `network/idempotency.interceptor.ts` for how it is
 * used.
 */
export const idempotencyKeys = cards_.table(
  'idempotency_keys',
  {
    userId: uuid('user_id').notNull(),
    route: text('route').notNull(),
    key: text('key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({
    pk: uniqueIndex('idempotency_keys_pkey').on(t.userId, t.route, t.key),
    createdIdx: index('idempotency_keys_created_idx').on(t.createdAt),
  }),
);

export const schema = {
  cards,
  cardVault,
  cardPins,
  cardControls,
  cardLimits,
  authorizations,
  captures,
  refunds,
  chargebacks,
  threeDsChallenges,
  physicalOrders,
  cardEvents,
  simMerchants,
  outbox,
  idempotencyKeys,
  cardTokens,
};
