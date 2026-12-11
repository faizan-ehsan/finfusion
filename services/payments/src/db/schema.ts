import {
  bigserial,
  boolean,
  date,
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

export const payments_ = pgSchema('payments');

export const paymentKind = payments_.enum('payment_kind', [
  'p2p',
  'link',
  'request',
  'scheduled',
  // M04: an item in a mass payout. Not a new posting scheme (§3d) — the ledger
  // sees the same S2 — but the origin is worth recording where the feed, the
  // receipt and an audit can all read it.
  'payout',
]);
export const paymentStatus = payments_.enum('payment_status', [
  'pending',
  'settled',
  'failed',
  'reversed',
]);
export const recipientChannel = payments_.enum('recipient_channel', [
  'tag',
  'email',
  'phone',
  'qr',
  'link',
  'contact',
]);

/**
 * A payment intent. The money it represents lives in the money service's
 * ledger — `entryId` is the join, and a row with `status = 'settled'` and a
 * null `entryId` would be a bug (there is nothing to prove the money moved).
 *
 * Amounts are `numeric(38,0)` and read back as strings: integer minor units,
 * never floats (ADR-006).
 */
export const payments = payments_.table(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: paymentKind('kind').notNull().default('p2p'),
    fromUserId: uuid('from_user_id').notNull(),
    toUserId: uuid('to_user_id').notNull(),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    feeMinor: numeric('fee_minor').notNull().default('0'),
    /** USD cents at the mid rate when the send was made (see migration note). */
    usdMinor: numeric('usd_minor').notNull().default('0'),
    status: paymentStatus('status').notNull().default('pending'),
    /** How the sender identified the recipient (event contract requires it). */
    channel: recipientChannel('channel').notNull().default('tag'),
    note: text('note'),
    entryId: uuid('entry_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    traceId: text('trace_id'),
    failureReason: text('failure_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('payments_idem_uq').on(t.fromUserId, t.idempotencyKey),
    fromIdx: index('payments_from_idx').on(t.fromUserId, t.createdAt),
    toIdx: index('payments_to_idx').on(t.toUserId, t.createdAt),
    statusIdx: index('payments_status_idx').on(t.status),
    velocityIdx: index('payments_velocity_idx').on(t.fromUserId, t.createdAt),
  }),
);

/** Append-only (enforced by trigger, not convention). */
export const paymentStatusHistory = payments_.table(
  'payment_status_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Monotonic ordering key — timestamps can tie, sequences cannot. */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    paymentId: uuid('payment_id').notNull(),
    fromStatus: paymentStatus('from_status'),
    toStatus: paymentStatus('to_status').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ paymentIdx: index('payment_history_payment_idx').on(t.paymentId, t.seq) }),
);

// --- Request money / split bills (M03 §5) -----------------------------------

export const requestKind = payments_.enum('request_kind', ['single', 'split']);
export const requestStatus = payments_.enum('request_status', [
  'pending',
  'partial',
  'completed',
  'cancelled',
  'expired',
]);
export const requestItemStatus = payments_.enum('request_item_status', [
  'pending',
  'paid',
  'declined',
  'cancelled',
]);
export const splitMethod = payments_.enum('split_method', ['even', 'custom', 'shares']);

/**
 * One ask. A split is a request whose per-person amounts were derived from a
 * total rather than typed individually — same lifecycle, same participants,
 * same detail screen — so it lives here rather than in a parallel table.
 */
export const paymentRequests = payments_.table(
  'payment_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requesterUserId: uuid('requester_user_id').notNull(),
    kind: requestKind('kind').notNull().default('single'),
    asset: text('asset').notNull(),
    totalMinor: numeric('total_minor').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    splitMethod: splitMethod('split_method'),
    status: requestStatus('status').notNull().default('pending'),
    note: text('note'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('requests_idem_uq').on(t.requesterUserId, t.idempotencyKey),
    requesterIdx: index('requests_requester_idx').on(t.requesterUserId, t.createdAt),
    statusIdx: index('requests_status_idx').on(t.status),
  }),
);

/** One participant's share of a request. */
export const paymentRequestItems = payments_.table(
  'payment_request_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id').notNull(),
    /** Null for an open request anyone holding the link may settle. */
    payeeUserId: uuid('payee_user_id'),
    amountMinor: numeric('amount_minor').notNull(),
    status: requestItemStatus('status').notNull().default('pending'),
    paymentId: uuid('payment_id'),
    declinedAt: timestamp('declined_at', { withTimezone: true }),
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
    reminderCount: integer('reminder_count').notNull().default(0),
    /** Organiser's ordering — even-split remainders go to the earliest. */
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    requestIdx: index('request_items_request_idx').on(t.requestId, t.position),
    payeeIdx: index('request_items_payee_idx').on(t.payeeUserId, t.status),
  }),
);

// --- Bank rails (M03 §4, §5) ------------------------------------------------

export const transferRail = payments_.enum('transfer_rail', ['instant', 'wire']);
export const transferStatus = payments_.enum('transfer_status', [
  'initiated',
  'processing',
  'settled',
  'returned',
  'failed',
]);

/** One virtual IBAN per user. */
export const ibans = payments_.table(
  'ibans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    iban: text('iban').notNull(),
    title: text('title').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userUq: uniqueIndex('ibans_user_uq').on(t.userId),
    ibanUq: uniqueIndex('ibans_iban_uq').on(t.iban),
  }),
);

/** An outbound transfer to a bank account, on one of the two rails. */
export const transfers = payments_.table(
  'transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    rail: transferRail('rail').notNull(),
    status: transferStatus('status').notNull().default('initiated'),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    feeMinor: numeric('fee_minor').notNull().default('0'),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    /**
     * The beneficiary as the risk service names counterparties — a pseudo-user
     * id derived from the IBAN (`policy/counterparty.ts`). Stored rather than
     * recomputed so `outbound_usd` can answer "have they paid this account
     * before" in SQL without a second copy of the hash. Null on rows written
     * before migration 0009.
     */
    counterpartyId: uuid('counterparty_id'),
    beneficiaryIban: text('beneficiary_iban').notNull(),
    /** Snapshotted at initiation — what the sender actually confirmed. */
    beneficiaryTitle: text('beneficiary_title').notNull(),
    beneficiaryBank: text('beneficiary_bank'),
    externalRef: text('external_ref'),
    etaAt: timestamp('eta_at', { withTimezone: true }),
    nextAdvanceAt: timestamp('next_advance_at', { withTimezone: true }),
    /** Consecutive failed `advance()` attempts; reset to 0 on any success. */
    advanceAttempts: integer('advance_attempts').notNull().default(0),
    holdEntryId: uuid('hold_entry_id'),
    settleEntryId: uuid('settle_entry_id'),
    returnEntryId: uuid('return_entry_id'),
    failureReason: text('failure_reason'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('transfers_idem_uq').on(t.userId, t.idempotencyKey),
    userIdx: index('transfers_user_idx').on(t.userId, t.createdAt),
    statusIdx: index('transfers_status_idx').on(t.status),
  }),
);

/** Append-only (enforced by trigger), ordered by `seq` rather than timestamp. */
export const transferStatusHistory = payments_.table(
  'transfer_status_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    transferId: uuid('transfer_id').notNull(),
    fromStatus: transferStatus('from_status'),
    toStatus: transferStatus('to_status').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ transferIdx: index('transfer_history_idx').on(t.transferId, t.seq) }),
);

/** What the rail reported, kept separate from what we posted. */
export const railReconciliation = payments_.table(
  'rail_reconciliation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    transferId: uuid('transfer_id').notNull(),
    externalRef: text('external_ref').notNull(),
    rail: transferRail('rail').notNull(),
    reportedStatus: transferStatus('reported_status').notNull(),
    reportedAmountMinor: numeric('reported_amount_minor').notNull(),
    reportedFeeMinor: numeric('reported_fee_minor').notNull().default('0'),
    reportedAt: timestamp('reported_at', { withTimezone: true }).notNull().defaultNow(),
    matched: boolean('matched'),
    discrepancy: text('discrepancy'),
  },
  (t) => ({
    refUq: uniqueIndex('rail_recon_ref_uq').on(t.externalRef, t.reportedStatus),
    transferIdx: index('rail_recon_transfer_idx').on(t.transferId),
  }),
);

// --- Payment links + guest checkout (M03 §4, §5) ----------------------------

export const linkStatus = payments_.enum('link_status', [
  'active',
  'paid',
  'cancelled',
  'expired',
]);

/**
 * A claimable payment intent.
 *
 * The token is deliberately **not** stored: it is derived from the id and
 * expiry and signed, so a database dump leaks nothing payable, and there is no
 * second value that can drift from the row it names.
 */
export const paymentLinks = payments_.table(
  'payment_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    payeeUserId: uuid('payee_user_id').notNull(),
    asset: text('asset').notNull(),
    /** Null means the payer chooses — a tip jar rather than an invoice. */
    amountMinor: numeric('amount_minor'),
    reusable: boolean('reusable').notNull().default(false),
    status: linkStatus('status').notNull().default('active'),
    title: text('title'),
    note: text('note'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    paidCount: integer('paid_count').notNull().default(0),
    paidTotalMinor: numeric('paid_total_minor').notNull().default('0'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('links_idem_uq').on(t.payeeUserId, t.idempotencyKey),
    payeeIdx: index('links_payee_idx').on(t.payeeUserId, t.createdAt),
    statusIdx: index('links_status_idx').on(t.status),
  }),
);

/** One payment against a link, by a registered user or by a guest. */
export const linkPayments = payments_.table(
  'link_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    linkId: uuid('link_id').notNull(),
    /** Null for a guest — enforced against `guest` by a table constraint. */
    payerUserId: uuid('payer_user_id'),
    guest: boolean('guest').notNull().default(false),
    /** Self-declared, never verified. For the receipt, not for identity. */
    guestName: text('guest_name'),
    guestEmail: text('guest_email'),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    feeMinor: numeric('fee_minor').notNull().default('0'),
    entryId: uuid('entry_id'),
    paymentId: uuid('payment_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('link_payments_idem_uq').on(t.linkId, t.idempotencyKey),
    linkIdx: index('link_payments_link_idx').on(t.linkId, t.createdAt),
  }),
);

// --- Scheduled payments (M03 §4, §5) ----------------------------------------

export const scheduleStatus = payments_.enum('schedule_status', [
  'active',
  'paused',
  'completed',
  'cancelled',
]);
export const scheduleRunStatus = payments_.enum('schedule_run_status', [
  'pending',
  'succeeded',
  'failed',
  'skipped',
]);

/** A standing instruction. See the migration for why `recurrence` is not cron. */
export const scheduledPayments = payments_.table(
  'scheduled_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    status: scheduleStatus('status').notNull().default('active'),
    recurrence: jsonb('recurrence').notNull(),
    /** Snapshotted at creation — editing a contact cannot redirect it later. */
    template: jsonb('template').notNull(),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    startAt: timestamp('start_at', { withTimezone: true }).notNull(),
    endAt: timestamp('end_at', { withTimezone: true }),
    maxOccurrences: integer('max_occurrences'),
    occurrences: integer('occurrences').notNull().default(0),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    /** Step-up is satisfied when the instruction is *created*, not when it runs. */
    authorisedWithStepUp: boolean('authorised_with_step_up').notNull().default(false),
    name: text('name'),
    note: text('note'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('schedules_idem_uq').on(t.userId, t.idempotencyKey),
    userIdx: index('schedules_user_idx').on(t.userId, t.createdAt),
  }),
);

/**
 * One occurrence of one schedule.
 *
 * The unique index on `(schedule_id, occurrence)` *is* the exactly-once
 * guarantee: two executors racing on the same due schedule cannot both insert
 * it. Leader election and queue semantics only reduce wasted work.
 */
export const scheduledRuns = payments_.table(
  'scheduled_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id').notNull(),
    occurrence: text('occurrence').notNull(),
    status: scheduleRunStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    paymentId: uuid('payment_id'),
    entryId: uuid('entry_id'),
    failureReason: text('failure_reason'),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    occurrenceUq: uniqueIndex('scheduled_runs_occurrence_uq').on(t.scheduleId, t.occurrence),
    scheduleIdx: index('scheduled_runs_schedule_idx').on(t.scheduleId, t.scheduledFor),
  }),
);

// --- Bills (M04 §5) ---------------------------------------------------------

export const billStatus = payments_.enum('bill_status', [
  'fetched',
  'paid',
  'failed',
  'expired',
]);

/**
 * A bill the user looked up, and possibly paid.
 *
 * A row exists from the moment of *fetch*, not payment. That is deliberate: a
 * lookup is the point at which a wrong reference is still harmless, and a fetch
 * never followed by a payment is itself worth seeing — support cases and fraud
 * both begin there. It is also what makes `bill.fetched` a topic of its own.
 *
 * The biller catalogue is not a table; it lives in `BillerGateway`. See the
 * header of `0008_bills.sql` for why.
 */
export const bills = payments_.table(
  'bills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    billerId: text('biller_id').notNull(),
    /**
     * Snapshotted at fetch (0010). Not looked up at read time: the user
     * approved *this* name, and a retired or renamed biller must not rewrite
     * what a paid receipt says. Same reasoning as `beneficiary_title`.
     */
    billerName: text('biller_name'),
    category: text('category').notNull(),
    reference: text('reference').notNull(),
    /**
     * Snapshotted at fetch, never re-read at payment time.
     *
     * The payment path re-fetches and compares: a bill whose amount moved
     * between looking and paying must not silently charge the new figure, which
     * is what reading it fresh at payment would do.
     */
    customerName: text('customer_name').notNull(),
    period: text('period').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    surchargeMinor: numeric('surcharge_minor').notNull().default('0'),
    feeMinor: numeric('fee_minor').notNull().default('0'),
    /** USD value at payment time, snapshotted for the tier limits (0009). */
    usdMinor: numeric('usd_minor').notNull().default('0'),
    /** The billed account, keyed by biller *and* reference — see 0009. */
    counterpartyId: uuid('counterparty_id'),
    asset: text('asset').notNull(),
    dueDate: timestamp('due_date', { withTimezone: true }).notNull(),
    status: billStatus('status').notNull().default('fetched'),
    /** What the biller said at fetch time. A state the UI has to render (0012). */
    alreadyPaid: boolean('already_paid').notNull().default(false),
    /** Set when an auto-pay rule paid this rather than a person (P4.4). */
    autopayRuleId: uuid('autopay_rule_id'),
    entryId: uuid('entry_id'),
    failureReason: text('failure_reason'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
  },
  (t) => ({
    idemUq: uniqueIndex('bills_idem_uq').on(t.userId, t.idempotencyKey),
    // Scoped by biller: a reference is only unique within one biller, since two
    // utilities may both issue consumer number 12345.
    referenceIdx: index('bills_biller_reference_idx').on(t.billerId, t.reference),
    userIdx: index('bills_user_created_idx').on(t.userId, t.createdAt),
  }),
);

export const billStatusHistory = payments_.table(
  'bill_status_history',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    billId: uuid('bill_id').notNull(),
    fromStatus: billStatus('from_status'),
    toStatus: billStatus('to_status').notNull(),
    reason: text('reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ billIdx: index('bill_history_bill_idx').on(t.billId, t.occurredAt) }),
);

/** A biller + reference the user keeps, so they need not retype it monthly. */
export const savedBillers = payments_.table(
  'saved_billers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    billerId: text('biller_id').notNull(),
    reference: text('reference').notNull(),
    /** What the user calls it: "Home electricity", "Mum's phone". */
    nickname: text('nickname'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ uq: uniqueIndex('saved_billers_uq').on(t.userId, t.billerId, t.reference) }),
);

// --- Auto-pay and reminders (M04 §4) ----------------------------------------

export const autopayStatus = payments_.enum('autopay_status', ['active', 'paused', 'cancelled']);
export const autopayRunStatus = payments_.enum('autopay_run_status', [
  'pending',
  'succeeded',
  'failed',
  'skipped',
]);

/**
 * A standing instruction to pay one billed account.
 *
 * Deliberately narrower than a scheduled payment: it names a biller and a
 * reference rather than an amount, because the amount is whatever the bill
 * says. That is the whole point of the feature, and also why the cap exists —
 * agreeing to pay "whatever the electricity company asks" needs a ceiling.
 */
export const autopayRules = payments_.table(
  'autopay_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    billerId: text('biller_id').notNull(),
    billerName: text('biller_name'),
    reference: text('reference').notNull(),
    asset: text('asset').notNull().default('USD'),
    /** Per-payment ceiling, enforced on the server when the rule runs. */
    maxAmountMinor: numeric('max_amount_minor').notNull(),
    /** How many days before the due date to pay. */
    payDaysBefore: integer('pay_days_before').notNull().default(3),
    status: autopayStatus('status').notNull().default('active'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastBillId: uuid('last_bill_id'),
    lastError: text('last_error'),
    /** When the runner next looks at this rule. Null unless active. */
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userIdx: index('autopay_rules_user_idx').on(t.userId, t.createdAt),
  }),
);

/**
 * One row per rule per billing period.
 *
 * The unique index on `(rule_id, period)` is what makes paying the same period
 * twice impossible; the row is claimed `pending` and updated in place across
 * retries so the claim survives them.
 */
export const autopayRuns = payments_.table(
  'autopay_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ruleId: uuid('rule_id').notNull(),
    period: text('period').notNull(),
    status: autopayRunStatus('status').notNull().default('pending'),
    billId: uuid('bill_id'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ periodUq: uniqueIndex('autopay_runs_period_uq').on(t.ruleId, t.period) }),
);

/** One reminder per billed account per period — enforced, not merely intended. */
export const billReminders = payments_.table(
  'bill_reminders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    billerId: text('biller_id').notNull(),
    reference: text('reference').notNull(),
    period: text('period').notNull(),
    dueDate: timestamp('due_date', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uq: uniqueIndex('bill_reminders_uq').on(t.userId, t.billerId, t.reference, t.period),
  }),
);

// --- Top-ups, donations, vouchers (M04 §4) ----------------------------------

export const topupStatus = payments_.enum('topup_status', ['pending', 'completed', 'failed']);
export const voucherStatus = payments_.enum('voucher_status', [
  'issued',
  'redeemed',
  'expired',
  'void',
]);

/** A phone recharge — often for somebody other than the payer. */
export const topups = payments_.table(
  'topups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    operatorId: text('operator_id').notNull(),
    operatorName: text('operator_name').notNull(),
    /** E.164 without the `+`, normalised on the way in. */
    msisdn: text('msisdn').notNull(),
    bundleId: text('bundle_id'),
    bundleName: text('bundle_name'),
    international: boolean('international').notNull().default(false),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    feeMinor: numeric('fee_minor').notNull().default('0'),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    counterpartyId: uuid('counterparty_id'),
    status: topupStatus('status').notNull().default('pending'),
    operatorRef: text('operator_ref'),
    entryId: uuid('entry_id'),
    failureReason: text('failure_reason'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({ userIdx: index('topups_user_created_idx').on(t.userId, t.createdAt) }),
);

export const savedNumbers = payments_.table(
  'saved_numbers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    msisdn: text('msisdn').notNull(),
    label: text('label'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ uq: uniqueIndex('saved_numbers_uq').on(t.userId, t.msisdn) }),
);

/** Money given away. Takes no platform fee — see posting-schemes §3c. */
export const donations = payments_.table(
  'donations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    causeId: text('cause_id').notNull(),
    causeName: text('cause_name').notNull(),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    counterpartyId: uuid('counterparty_id'),
    /** Anonymous to the cause; the receipt still names the donor. */
    anonymous: boolean('anonymous').notNull().default(false),
    recurring: boolean('recurring').notNull().default(false),
    status: topupStatus('status').notNull().default('pending'),
    entryId: uuid('entry_id'),
    failureReason: text('failure_reason'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({ userIdx: index('donations_user_created_idx').on(t.userId, t.createdAt) }),
);

/**
 * A bearer instrument. The code itself is never stored — only its hash and a
 * display prefix — so a database leak is not a payout. See 0013.
 */
export const vouchers = payments_.table(
  'vouchers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    buyerUserId: uuid('buyer_user_id').notNull(),
    codeHash: text('code_hash').notNull(),
    codePrefix: text('code_prefix').notNull(),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    status: voucherStatus('status').notNull().default('issued'),
    note: text('note'),
    redeemedByUserId: uuid('redeemed_by_user_id'),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    purchaseEntryId: uuid('purchase_entry_id'),
    redeemEntryId: uuid('redeem_entry_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ codeUq: uniqueIndex('vouchers_code_uq').on(t.codeHash) }),
);

// --- Remittance (M04 §4, screens 43–44) -------------------------------------

export const remittanceStatusEnum = payments_.enum('remittance_status', [
  'quoted',
  'funded',
  'compliance_hold',
  'processing',
  'delivered',
  'refunded',
  'failed',
]);
export const deliveryMethod = payments_.enum('delivery_method', ['wallet', 'bank', 'cash_pickup']);

/** A price, promised for a short time. The rate shown is the rate charged. */
export const remittanceQuotes = payments_.table(
  'remittance_quotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    corridorId: text('corridor_id').notNull(),
    sendAsset: text('send_asset').notNull(),
    receiveAsset: text('receive_asset').notNull(),
    delivery: deliveryMethod('delivery').notNull(),
    sendMinor: numeric('send_minor').notNull(),
    feeMinor: numeric('fee_minor').notNull(),
    receiveMinor: numeric('receive_minor').notNull(),
    /** Both rates are kept, so "what was the spread?" stays answerable. */
    midRateMinor: numeric('mid_rate_minor').notNull(),
    rateMinor: numeric('rate_minor').notNull(),
    spreadBps: integer('spread_bps').notNull(),
    estimatedMinutes: integer('estimated_minutes').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ userIdx: index('remittance_quotes_user_idx').on(t.userId, t.createdAt) }),
);

export const remittances = payments_.table(
  'remittances',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    quoteId: uuid('quote_id').notNull(),
    corridorId: text('corridor_id').notNull(),
    sendAsset: text('send_asset').notNull(),
    receiveAsset: text('receive_asset').notNull(),
    delivery: deliveryMethod('delivery').notNull(),
    sendMinor: numeric('send_minor').notNull(),
    feeMinor: numeric('fee_minor').notNull(),
    receiveMinor: numeric('receive_minor').notNull(),
    rateMinor: numeric('rate_minor').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    recipientName: text('recipient_name').notNull(),
    recipientDetail: text('recipient_detail').notNull(),
    recipientUserId: uuid('recipient_user_id'),
    status: remittanceStatusEnum('status').notNull().default('funded'),
    counterpartyId: uuid('counterparty_id'),
    partnerRef: text('partner_ref'),
    failureReason: text('failure_reason'),
    complianceReason: text('compliance_reason'),
    /** S14 reserve, S15 out, S15 in, and the release if it does not go. */
    fundEntryId: uuid('fund_entry_id'),
    outEntryId: uuid('out_entry_id'),
    inEntryId: uuid('in_entry_id'),
    refundEntryId: uuid('refund_entry_id'),
    attempts: integer('attempts').notNull().default(0),
    nextAdvanceAt: timestamp('next_advance_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    /** Which saved payee this went to, if it went to one. Null for a one-off. */
    recipientId: uuid('recipient_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => ({
    idemUq: uniqueIndex('remittances_idem_uq').on(t.userId, t.idempotencyKey),
    quoteUq: uniqueIndex('remittances_quote_uq').on(t.quoteId),
  }),
);

// --- Savings (M04 §4, screens 54–56) ----------------------------------------

export const savingsPocketKind = payments_.enum('savings_pocket_kind', ['goal', 'term']);
export const savingsPocketStatus = payments_.enum('savings_pocket_status', [
  'open',
  'matured',
  'closed',
]);
export const savingsMovementSource = payments_.enum('savings_movement_source', [
  'manual',
  'round_up',
  'auto_save',
  'profit',
  'withdrawal',
  'maturity',
]);
export const savingsRuleKind = payments_.enum('savings_rule_kind', ['round_up', 'auto_save']);

/**
 * A pocket is a ledger sub-account with a name on it.
 *
 * There is no balance column: the balance lives in
 * `LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId>` and is read from the money
 * service, the same way wallet balances are. A second copy here would disagree
 * the first time a posting succeeded and an UPDATE did not.
 */
export const savingsPockets = payments_.table(
  'savings_pockets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    asset: text('asset').notNull(),
    kind: savingsPocketKind('kind').notNull().default('goal'),
    status: savingsPocketStatus('status').notNull().default('open'),
    name: text('name').notNull(),
    goalMinor: numeric('goal_minor'),
    targetDate: date('target_date'),
    termDays: integer('term_days'),
    rateBps: integer('rate_bps'),
    maturesAt: timestamp('matures_at', { withTimezone: true }),
    principalMinor: numeric('principal_minor'),
    accruedMinor: numeric('accrued_minor').notNull().default('0'),
    accruedThrough: date('accrued_through'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => ({
    userIdx: index('savings_pockets_user_idx').on(t.userId, t.status, t.createdAt),
    accrualIdx: index('savings_pockets_accrual_idx').on(t.kind, t.status, t.accruedThrough),
  }),
);

/** Every movement in or out, and the ledger entry that made it real. */
export const savingsMovements = payments_.table(
  'savings_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pocketId: uuid('pocket_id').notNull(),
    userId: uuid('user_id').notNull(),
    asset: text('asset').notNull(),
    source: savingsMovementSource('source').notNull(),
    /** Positive in, negative out — one expression to sum instead of a CASE. */
    amountMinor: numeric('amount_minor').notNull(),
    entryId: uuid('entry_id').notNull(),
    causeRef: text('cause_ref'),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex('savings_movements_idem_uq').on(t.idempotencyKey),
    pocketIdx: index('savings_movements_pocket_idx').on(t.pocketId, t.createdAt),
    causeIdx: index('savings_movements_cause_idx').on(t.userId, t.source, t.causeRef),
  }),
);

/** Round-up and auto-save, as configuration rather than code. */
export const savingsRules = payments_.table(
  'savings_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    pocketId: uuid('pocket_id').notNull(),
    kind: savingsRuleKind('kind').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    roundToMinor: numeric('round_to_minor'),
    maxRoundUpMinor: numeric('max_round_up_minor'),
    amountMinor: numeric('amount_minor'),
    cadence: text('cadence'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    onePerKindUq: uniqueIndex('savings_rules_one_per_kind_uq').on(t.pocketId, t.kind),
    userIdx: index('savings_rules_user_idx').on(t.userId, t.kind, t.enabled),
    dueIdx: index('savings_rules_due_idx').on(t.nextRunAt),
  }),
);

// --- Mass payouts (M04 §4, screens 46–47) -----------------------------------

export const payoutBatchStatus = payments_.enum('payout_batch_status', [
  'validating',
  'invalid',
  'awaiting_approval',
  'queued',
  'processing',
  'completed',
  'failed',
  'cancelled',
]);
export const payoutItemStatus = payments_.enum('payout_item_status', [
  'pending',
  'paid',
  'failed',
  'skipped',
]);
export const payoutDestination = payments_.enum('payout_destination', ['wallet', 'bank']);

/** A batch is a scheduling construct — it posts nothing (§3d). */
export const payoutBatches = payments_.table(
  'payout_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    source: text('source').notNull(),
    filename: text('filename'),
    asset: text('asset').notNull(),
    status: payoutBatchStatus('status').notNull().default('validating'),
    itemCount: integer('item_count').notNull().default(0),
    paidCount: integer('paid_count').notNull().default(0),
    failedCount: integer('failed_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    totalMinor: numeric('total_minor').notNull().default('0'),
    paidMinor: numeric('paid_minor').notNull().default('0'),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    /** Rows rejected at validation, so screen 46 can show the file back. */
    rejected: jsonb('rejected').notNull().default([]),
    requiresApproval: boolean('requires_approval').notNull().default(false),
    approvedBy: uuid('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    failureReason: text('failure_reason'),
    idempotencyKey: text('idempotency_key').notNull(),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({
    idemUq: uniqueIndex('payout_batches_idem_uq').on(t.userId, t.idempotencyKey),
    userIdx: index('payout_batches_user_idx').on(t.userId, t.createdAt),
    statusIdx: index('payout_batches_status_idx').on(t.status, t.createdAt),
  }),
);

export const payoutItems = payments_.table(
  'payout_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull(),
    /** The uploader's own line number — half of `payout:<batchId>:<rowNumber>`. */
    rowNumber: integer('row_number').notNull(),
    destination: payoutDestination('destination').notNull(),
    recipientRef: text('recipient_ref').notNull(),
    recipientName: text('recipient_name'),
    recipientUserId: uuid('recipient_user_id'),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    reference: text('reference'),
    status: payoutItemStatus('status').notNull().default('pending'),
    entryId: uuid('entry_id'),
    paymentId: uuid('payment_id'),
    transferId: uuid('transfer_id'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => ({
    rowUq: uniqueIndex('payout_items_row_uq').on(t.batchId, t.rowNumber),
    idemUq: uniqueIndex('payout_items_idem_uq').on(t.batchId, t.idempotencyKey),
    pendingIdx: index('payout_items_pending_idx').on(t.batchId, t.status, t.rowNumber),
  }),
);

/** Append-only: "failed then succeeded on the third attempt" is a story worth keeping. */
export const payoutItemEvents = payments_.table(
  'payout_item_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    itemId: uuid('item_id').notNull(),
    fromStatus: payoutItemStatus('from_status'),
    toStatus: payoutItemStatus('to_status').notNull(),
    reason: text('reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ idx: index('payout_item_events_idx').on(t.itemId, t.occurredAt) }),
);

/** Payees abroad, kept so they need not be retyped (screen 45). */
export const remittanceRecipients = payments_.table(
  'remittance_recipients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    corridorId: text('corridor_id').notNull(),
    delivery: deliveryMethod('delivery').notNull(),
    nickname: text('nickname').notNull(),
    fullName: text('full_name').notNull(),
    detail: text('detail').notNull(),
    bankName: text('bank_name'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uq: uniqueIndex('remittance_recipients_uq').on(t.userId, t.corridorId, t.delivery, t.detail),
    userIdx: index('remittance_recipients_user_idx').on(t.userId, t.lastUsedAt),
  }),
);

/** The tracking timeline — carries the corridor's own stage label, not just the enum. */
export const remittanceEvents = payments_.table(
  'remittance_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    remittanceId: uuid('remittance_id').notNull(),
    fromStatus: remittanceStatusEnum('from_status'),
    toStatus: remittanceStatusEnum('to_status').notNull(),
    stage: text('stage'),
    reason: text('reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ idx: index('remittance_events_idx').on(t.remittanceId, t.occurredAt) }),
);

// --- Receipts (M03 §4, §5, §9) ----------------------------------------------

export const receiptStatus = payments_.enum('receipt_status', ['pending', 'ready', 'failed']);

/**
 * One PDF per activity item, stored in MinIO.
 *
 * `subject_kind` exists because the activity feed spans three tables — a bare
 * `payment_id` (as M03 §5 names it) could not reference a bank transfer.
 */
export const receipts = payments_.table(
  'receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: uuid('subject_id').notNull(),
    /**
     * Who the receipt is *for*. One row per (movement, party): the same payment
     * is "sent" to one side and "received" by the other, so a single shared PDF
     * would be wrong for one of its two readers.
     */
    userId: uuid('user_id').notNull(),
    status: receiptStatus('status').notNull().default('pending'),
    storageKey: text('storage_key'),
    bytes: integer('bytes'),
    sha256: text('sha256'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    failureReason: text('failure_reason'),
    generatedAt: timestamp('generated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    subjectUq: uniqueIndex('receipts_subject_uq').on(t.subjectKind, t.subjectId, t.userId),
    userIdx: index('receipts_user_idx').on(t.userId, t.createdAt),
  }),
);

/** Transactional outbox — written in the same transaction as the state change. */
export const outbox = payments_.table(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topic: text('topic').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    // P7.3: the engagement service, a second destination with its own retry.
    forwardedAt: timestamp('forwarded_at', { withTimezone: true }),
    forwardAttempts: integer('forward_attempts').notNull().default(0),
    forwardError: text('forward_error'),
  },
  (t) => ({ pendingIdx: index('outbox_pending_idx').on(t.publishedAt, t.createdAt) }),
);

// --- Budgeting analytics (M04 §4, screen 17) ---------------------------------

/**
 * Spend categories. Seeded rows rather than a TypeScript union — unlike billers,
 * operators and corridors, a category needs no engine behind it, and a user will
 * eventually want their own. See `0021_analytics.sql`.
 */
export const categories = payments_.table('categories', {
  slug: text('slug').primaryKey(),
  labelEn: text('label_en').notNull(),
  labelUr: text('label_ur').notNull(),
  parent: text('parent'),
  /** Counts toward "money spent". False for savings and self-transfers. */
  isSpending: boolean('is_spending').notNull().default(true),
  isIncome: boolean('is_income').notNull().default(false),
  sortOrder: integer('sort_order').notNull().default(100),
  isSystem: boolean('is_system').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const categorySource = payments_.enum('category_source', ['rule', 'manual', 'model']);

/**
 * One categorised movement, carrying the facts needed to aggregate it.
 *
 * Denormalised on purpose: the activity feed is a `UNION ALL` over eight tables,
 * and every insights query would otherwise scan all of them. Safe because these
 * are settled facts rather than balances — see `0021_analytics.sql`.
 *
 * Keyed on `(userId, txKind, txId)`, not `txId`: the feed reuses source-table
 * ids across kinds, and two parties to one movement may categorise it
 * differently.
 */
export const transactionCategories = payments_.table(
  'transaction_categories',
  {
    userId: uuid('user_id').notNull(),
    txKind: text('tx_kind').notNull(),
    txId: uuid('tx_id').notNull(),

    category: text('category').notNull(),
    source: categorySource('source').notNull().default('rule'),
    confidence: numeric('confidence').notNull().default('1.000'),
    reason: text('reason'),

    direction: text('direction').notNull(),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    usdMinor: numeric('usd_minor').notNull().default('0'),
    counterparty: text('counterparty'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    userIdx: index('transaction_categories_user_idx').on(t.userId, t.occurredAt),
    spendIdx: index('transaction_categories_spend_idx').on(
      t.userId,
      t.direction,
      t.occurredAt,
      t.category,
    ),
    reviewIdx: index('transaction_categories_review_idx').on(t.userId, t.source, t.confidence),
  }),
);

/** A monthly cap per category. Screen 17's "set budgets". */
export const budgets = payments_.table(
  'budgets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    category: text('category').notNull(),
    period: text('period').notNull().default('monthly'),
    asset: text('asset').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    onePerCategoryUq: uniqueIndex('budgets_one_per_category_uq').on(
      t.userId,
      t.category,
      t.period,
    ),
  }),
);

// --- M06: merchant payments and card activity (migration 0022) ---------------

export const merchantPaymentStatus = payments_.enum('merchant_payment_status', ['pending', 'completed', 'failed']);

/** A customer's wallet payment to a FinFusion merchant — their side of S21, keyed by the merchant's payment id. */
export const merchantPayments = payments_.table('merchant_payments', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  merchantId: uuid('merchant_id').notNull(),
  merchantName: text('merchant_name').notNull(),
  counterpartyId: uuid('counterparty_id').notNull(),
  source: text('source').notNull(),
  description: text('description'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
  usdMinor: numeric('usd_minor', { precision: 38, scale: 0 }).notNull().default('0'),
  status: merchantPaymentStatus('status').notNull().default('pending'),
  entryId: uuid('entry_id'),
  failureReason: text('failure_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A merchant refund reaching the customer's wallet. */
export const merchantRefunds = payments_.table('merchant_refunds', {
  id: uuid('id').primaryKey(),
  paymentId: uuid('payment_id').notNull(),
  userId: uuid('user_id').notNull(),
  merchantId: uuid('merchant_id').notNull(),
  merchantName: text('merchant_name').notNull(),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
  entryId: uuid('entry_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A business's withdrawal arriving in its owner's wallet (P6.7, S29; migration 0024). */
export const merchantWithdrawals = payments_.table('merchant_withdrawals', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  merchantId: uuid('merchant_id').notNull(),
  merchantName: text('merchant_name').notNull(),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
  entryId: uuid('entry_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Cash-in and cash-out at a FinFusion agent (P7.2, S31/S32; migration 0026):
 * the customer's limits (a cash-out is outbound) and their feed.
 */
export const agentCash = payments_.table('agent_cash', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  kind: text('kind').$type<'cash_in' | 'cash_out'>().notNull(),
  agentId: uuid('agent_id').notNull(),
  agentName: text('agent_name').notNull(),
  agentCode: text('agent_code').notNull(),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
  feeMinor: numeric('fee_minor', { precision: 38, scale: 0 }).notNull().default('0'),
  usdMinor: numeric('usd_minor', { precision: 38, scale: 0 }).notNull().default('0'),
  status: text('status').$type<'pending' | 'completed' | 'failed'>().notNull().default('pending'),
  entryId: uuid('entry_id'),
  failureReason: text('failure_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Card captures, refunds and chargebacks, projected from card-issuing's events for the feed. */
export const cardActivity = payments_.table('card_activity', {
  eventId: uuid('event_id').primaryKey(),
  kind: text('kind').notNull(),
  refId: uuid('ref_id').notNull(),
  userId: uuid('user_id').notNull(),
  cardId: uuid('card_id').notNull(),
  cardLast4: text('card_last4'),
  merchantName: text('merchant_name'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor', { precision: 38, scale: 0 }).notNull(),
  entryId: uuid('entry_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schema = {
  payments,
  paymentStatusHistory,
  paymentRequests,
  paymentRequestItems,
  ibans,
  transfers,
  transferStatusHistory,
  railReconciliation,
  paymentLinks,
  linkPayments,
  scheduledPayments,
  scheduledRuns,
  receipts,
  bills,
  billStatusHistory,
  savedBillers,
  autopayRules,
  autopayRuns,
  billReminders,
  topups,
  savedNumbers,
  donations,
  vouchers,
  remittanceQuotes,
  remittances,
  remittanceEvents,
  remittanceRecipients,
  payoutBatches,
  payoutItems,
  payoutItemEvents,
  savingsPockets,
  savingsMovements,
  savingsRules,
  categories,
  transactionCategories,
  budgets,
  merchantPayments,
  merchantRefunds,
  merchantWithdrawals,
  agentCash,
  cardActivity,
  outbox,
};
