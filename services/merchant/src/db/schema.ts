import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * The `merchant` schema. Every table here is created by a migration in
 * `./migrations`, which carries the CHECK constraints this file cannot express;
 * this file is the typed view the service queries through. Read them together.
 */
export const merchant_ = pgSchema('merchant');

// --- Enums -------------------------------------------------------------------

export const BUSINESS_TYPES = ['individual', 'sole_proprietor', 'partnership', 'company', 'nonprofit'] as const;
export const businessType = merchant_.enum('business_type', BUSINESS_TYPES);

export const KYB_STATUSES = ['not_started', 'draft', 'in_review', 'more_info', 'approved', 'rejected'] as const;
export type KybStatus = (typeof KYB_STATUSES)[number];
export const kybStatus = merchant_.enum('kyb_status', KYB_STATUSES);

export const merchantStatus = merchant_.enum('merchant_status', ['active', 'suspended']);

export const MEMBER_ROLES = ['owner', 'admin', 'developer', 'finance', 'support', 'cashier', 'viewer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const memberRole = merchant_.enum('member_role', MEMBER_ROLES);

export const INVITE_STATUSES = ['pending', 'accepted', 'declined', 'revoked', 'expired'] as const;
export const inviteStatus = merchant_.enum('invite_status', INVITE_STATUSES);

// --- Merchants ---------------------------------------------------------------

export const merchants = merchant_.table(
  'merchants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id').notNull(),
    displayName: text('display_name').notNull(),
    legalName: text('legal_name'),
    businessType: businessType('business_type'),
    country: text('country').notNull(),
    mcc: text('mcc'),
    website: text('website'),
    description: text('description'),
    supportEmail: text('support_email'),
    supportPhone: text('support_phone'),
    statementDescriptor: text('statement_descriptor'),
    defaultAsset: text('default_asset').notNull().default('USD'),
    brandColor: text('brand_color').notNull().default('#4F46E5'),
    vatNumber: text('vat_number'),
    status: merchantStatus('status').notNull().default('active'),
    kybStatus: kybStatus('kyb_status').notNull().default('not_started'),
    kybCaseId: uuid('kyb_case_id'),
    kybReason: text('kyb_reason'),
    kybSubmittedAt: timestamp('kyb_submitted_at', { withTimezone: true }),
    kybDecidedAt: timestamp('kyb_decided_at', { withTimezone: true }),
    kybSyncedAt: timestamp('kyb_synced_at', { withTimezone: true }),
    liveEnabledAt: timestamp('live_enabled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ ownerIdx: index('merchants_owner_idx').on(t.ownerUserId) }),
);

export const merchantUbos = merchant_.table('merchant_ubos', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  fullName: text('full_name').notNull(),
  ownershipPct: integer('ownership_pct').notNull(),
  nationality: text('nationality').notNull(),
  isDirector: boolean('is_director').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- Team --------------------------------------------------------------------

export const merchantMembers = merchant_.table(
  'merchant_members',
  {
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    role: memberRole('role').notNull(),
    invitedBy: uuid('invited_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.merchantId, t.userId] }) }),
);

export const merchantInvites = merchant_.table('merchant_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  inviteeUserId: uuid('invitee_user_id').notNull(),
  inviteeLabel: text('invitee_label').notNull(),
  role: memberRole('role').notNull(),
  status: inviteStatus('status').notNull().default('pending'),
  invitedBy: uuid('invited_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
});

export const notificationPrefs = merchant_.table(
  'notification_prefs',
  {
    merchantId: uuid('merchant_id').notNull(),
    userId: uuid('user_id').notNull(),
    eventKey: text('event_key').notNull(),
    enabled: boolean('enabled').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.merchantId, t.userId, t.eventKey] }) }),
);

// --- API keys (P6.2) ----------------------------------------------------------

export const KEY_MODES = ['test', 'live'] as const;
export type KeyMode = (typeof KEY_MODES)[number];
export const keyMode = merchant_.enum('key_mode', KEY_MODES);
export const keyStatus = merchant_.enum('key_status', ['active', 'revoked']);

export const apiKeys = merchant_.table('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  mode: keyMode('mode').notNull(),
  keyId: text('key_id').notNull(),
  secretEnc: text('secret_enc').notNull(),
  secretIv: text('secret_iv').notNull(),
  secretTag: text('secret_tag').notNull(),
  keyVersion: integer('key_version').notNull().default(1),
  secretLast4: text('secret_last4').notNull(),
  permissions: text('permissions').array().notNull(),
  ipAllowlist: text('ip_allowlist').array().notNull().default([]),
  status: keyStatus('status').notNull().default('active'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  rotatedTo: uuid('rotated_to'),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  lastUsedIp: text('last_used_ip'),
});

/** Nonces a key has used inside the timestamp window (migration 0003). */
export const apiRequestNonces = merchant_.table('api_request_nonces', {
  nonceHash: text('nonce_hash').primaryKey(),
  apiKeyId: uuid('api_key_id').notNull(),
  seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- Acquiring (P6.3, migration 0004) ------------------------------------------------
//
// Amounts are `numeric(38,0)` minor units, read back as strings and converted
// with BigInt at the edge — the platform's rule since ADR-006.

export const PAYMENT_METHODS = ['wallet', 'card'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const paymentMethod = merchant_.enum('payment_method', PAYMENT_METHODS);

export const PAYMENT_STATUSES = ['processing', 'requires_action', 'succeeded', 'failed', 'canceled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const paymentStatus = merchant_.enum('payment_status', PAYMENT_STATUSES);

export const SESSION_STATUSES = ['open', 'processing', 'requires_action', 'completed', 'expired', 'canceled'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export const sessionStatus = merchant_.enum('session_status', SESSION_STATUSES);

export const refundStatus = merchant_.enum('refund_status', ['processing', 'succeeded', 'failed']);
export const FULFILLMENT_STATUSES = ['unfulfilled', 'fulfilled', 'canceled'] as const;
export const fulfillmentStatus = merchant_.enum('fulfillment_status', FULFILLMENT_STATUSES);
export const mandateStatus = merchant_.enum('mandate_status', ['active', 'revoked']);

/** Where a payment came from — the same list the events contract declares. */
export const PAYMENT_SOURCES = ['checkout', 'api', 'link', 'button', 'pos', 'invoice', 'subscription'] as const;
export type PaymentSource = (typeof PAYMENT_SOURCES)[number];

export interface LineItem {
  name: string;
  quantity: number;
  /** Minor units, as a string. */
  unitAmountMinor: string;
}

export interface OrderNote {
  at: string;
  byUserId: string | null;
  text: string;
}

export const customers = merchant_.table('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  userId: uuid('user_id'),
  email: text('email'),
  name: text('name'),
  phone: text('phone'),
  externalRef: text('external_ref'),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const paymentMandates = merchant_.table('payment_mandates', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  customerId: uuid('customer_id').notNull(),
  userId: uuid('user_id'),
  method: paymentMethod('method').notNull(),
  cardTokenEnc: text('card_token_enc'),
  cardTokenIv: text('card_token_iv'),
  cardTokenTag: text('card_token_tag'),
  keyVersion: integer('key_version').notNull().default(1),
  cardLast4: text('card_last4'),
  cardScheme: text('card_scheme'),
  cardExpMonth: integer('card_exp_month'),
  cardExpYear: integer('card_exp_year'),
  status: mandateStatus('status').notNull().default('active'),
  /** The payment that proved the method — null for one granted at a setup (P6.6: a free trial). */
  createdFromPaymentId: uuid('created_from_payment_id'),
  createdVia: text('created_via').$type<'payment' | 'setup'>().notNull().default('payment'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: text('revoked_by'),
});

export const checkoutSessions = merchant_.table('checkout_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  status: sessionStatus('status').notNull().default('open'),
  source: text('source').$type<PaymentSource>().notNull(),
  sourceRef: uuid('source_ref'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  description: text('description'),
  lineItems: jsonb('line_items').$type<LineItem[]>().notNull().default([]),
  orderReference: text('order_reference'),
  customerId: uuid('customer_id'),
  customerEmail: text('customer_email'),
  allowedMethods: paymentMethod('allowed_methods').array().notNull(),
  savePaymentMethod: boolean('save_payment_method').notNull().default(false),
  successUrl: text('success_url'),
  cancelUrl: text('cancel_url'),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  paymentId: uuid('payment_id'),
  lastErrorCode: text('last_error_code'),
  lastErrorMessage: text('last_error_message'),
  createdByKind: text('created_by_kind').$type<'user' | 'api_key' | 'public' | 'system'>().notNull(),
  createdById: uuid('created_by_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const payments = merchant_.table('payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  sessionId: uuid('session_id'),
  customerId: uuid('customer_id'),
  userId: uuid('user_id'),
  /** The invoice this payment paid (part of), when it came through a hosted invoice (P6.5). */
  invoiceId: uuid('invoice_id'),
  /** The subscription, and the period of it, this payment was charged for (P6.6). */
  subscriptionId: uuid('subscription_id'),
  subscriptionCycleId: uuid('subscription_cycle_id'),
  mandateId: uuid('mandate_id'),
  method: paymentMethod('method').notNull(),
  source: text('source').$type<PaymentSource>().notNull(),
  initiatedBy: text('initiated_by').$type<'customer' | 'merchant'>().notNull().default('customer'),
  status: paymentStatus('status').notNull().default('processing'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  feeMinor: numeric('fee_minor').notNull().default('0'),
  reserveMinor: numeric('reserve_minor').notNull().default('0'),
  netMinor: numeric('net_minor').notNull().default('0'),
  feeRemainingMinor: numeric('fee_remaining_minor').notNull().default('0'),
  reserveRemainingMinor: numeric('reserve_remaining_minor').notNull().default('0'),
  pendingRemainingMinor: numeric('pending_remaining_minor').notNull().default('0'),
  refundedMinor: numeric('refunded_minor').notNull().default('0'),
  description: text('description'),
  orderReference: text('order_reference'),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  cardAuthorizationId: uuid('card_authorization_id'),
  cardCaptureId: uuid('card_capture_id'),
  cardLast4: text('card_last4'),
  cardScheme: text('card_scheme'),
  threeDs: boolean('three_ds').notNull().default(false),
  challengeId: uuid('challenge_id'),
  saveMandate: boolean('save_mandate').notNull().default(false),
  credentialEnc: text('credential_enc'),
  credentialIv: text('credential_iv'),
  credentialTag: text('credential_tag'),
  cardExpMonth: integer('card_exp_month'),
  cardExpYear: integer('card_exp_year'),
  entryId: uuid('entry_id'),
  customerSide: text('customer_side').$type<'none' | 'pending' | 'done'>().notNull().default('none'),
  failureCode: text('failure_code'),
  failureMessage: text('failure_message'),
  settleAfter: timestamp('settle_after', { withTimezone: true }),
  reserveReleaseAfter: timestamp('reserve_release_after', { withTimezone: true }),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  reserveReleasedAt: timestamp('reserve_released_at', { withTimezone: true }),
  /** The run that settled this payment, and what it settled — its pending remainder then (P6.7). */
  settlementId: uuid('settlement_id'),
  settledMinor: numeric('settled_minor'),
  /** The run that released its reserve, and how much was left to release. */
  reserveReleaseId: uuid('reserve_release_id'),
  reserveReleasedMinor: numeric('reserve_released_minor'),
  /** What lost disputes returned to the customer (P6.8) — a refund cannot return it again. */
  disputedMinor: numeric('disputed_minor').notNull().default('0'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  succeededAt: timestamp('succeeded_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const refunds = merchant_.table('refunds', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  paymentId: uuid('payment_id').notNull(),
  status: refundStatus('status').notNull().default('processing'),
  amountMinor: numeric('amount_minor').notNull(),
  feeBackMinor: numeric('fee_back_minor').notNull().default('0'),
  fromReserveMinor: numeric('from_reserve_minor').notNull().default('0'),
  fromPendingMinor: numeric('from_pending_minor').notNull().default('0'),
  fromSettledMinor: numeric('from_settled_minor').notNull().default('0'),
  reason: text('reason'),
  entryId: uuid('entry_id'),
  cardRefundId: uuid('card_refund_id'),
  customerSide: text('customer_side').$type<'none' | 'pending' | 'done'>().notNull().default('none'),
  failureCode: text('failure_code'),
  failureMessage: text('failure_message'),
  requestedByKind: text('requested_by_kind').$type<'user' | 'api_key' | 'system'>().notNull(),
  requestedById: uuid('requested_by_id'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  succeededAt: timestamp('succeeded_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const orders = merchant_.table('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  paymentId: uuid('payment_id').notNull(),
  sessionId: uuid('session_id'),
  customerId: uuid('customer_id'),
  reference: text('reference'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  lineItems: jsonb('line_items').$type<LineItem[]>().notNull().default([]),
  fulfillmentStatus: fulfillmentStatus('fulfillment_status').notNull().default('unfulfilled'),
  fulfilledAt: timestamp('fulfilled_at', { withTimezone: true }),
  notes: jsonb('notes').$type<OrderNote[]>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const paymentLinks = merchant_.table('payment_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  kind: text('kind').$type<'link' | 'static_qr'>().notNull().default('link'),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  description: text('description'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor'),
  minAmountMinor: numeric('min_amount_minor'),
  maxAmountMinor: numeric('max_amount_minor'),
  allowedMethods: paymentMethod('allowed_methods').array().notNull(),
  active: boolean('active').notNull().default(true),
  maxUses: integer('max_uses'),
  uses: integer('uses').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  successUrl: text('success_url'),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const paymentButtons = merchant_.table('payment_buttons', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  name: text('name').notNull(),
  label: text('label').$type<'pay' | 'buy' | 'donate' | 'checkout' | 'book'>().notNull().default('pay'),
  description: text('description'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor'),
  minAmountMinor: numeric('min_amount_minor'),
  maxAmountMinor: numeric('max_amount_minor'),
  allowedMethods: paymentMethod('allowed_methods').array().notNull(),
  allowedOrigins: text('allowed_origins').array().notNull().default([]),
  style: jsonb('style').$type<Record<string, string>>().notNull().default({}),
  successUrl: text('success_url'),
  active: boolean('active').notNull().default(true),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const checkoutSettings = merchant_.table('checkout_settings', {
  merchantId: uuid('merchant_id')
    .primaryKey()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  logoUrl: text('logo_url'),
  accentColor: text('accent_color'),
  defaultMethods: paymentMethod('default_methods').array().notNull(),
  sessionTtlMinutes: integer('session_ttl_minutes').notNull().default(60),
  collectEmail: boolean('collect_email').notNull().default(false),
  customMessage: text('custom_message'),
  termsUrl: text('terms_url'),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const merchantEvents = merchant_.table('merchant_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  type: text('type').notNull(),
  objectId: uuid('object_id').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Set once the webhook fan-out has made this event's deliveries (P6.4). */
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
});

// --- Webhooks (P6.4) ------------------------------------------------------------

export const webhookEndpointStatus = merchant_.enum('webhook_endpoint_status', ['enabled', 'disabled']);
export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'succeeded', 'dead', 'canceled'] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];
export const webhookDeliveryStatus = merchant_.enum('webhook_delivery_status', WEBHOOK_DELIVERY_STATUSES);
export const webhookDeliveryKind = merchant_.enum('webhook_delivery_kind', ['event', 'replay', 'test']);
export type WebhookDeliveryKind = (typeof webhookDeliveryKind.enumValues)[number];

export const webhookEndpoints = merchant_.table('webhook_endpoints', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  url: text('url').notNull(),
  description: text('description'),
  events: text('events').array().notNull(),
  status: webhookEndpointStatus('status').notNull().default('enabled'),
  secretCiphertext: text('secret_ciphertext').notNull(),
  secretIv: text('secret_iv').notNull(),
  secretTag: text('secret_tag').notNull(),
  secretHint: text('secret_hint').notNull(),
  prevSecretCiphertext: text('prev_secret_ciphertext'),
  prevSecretIv: text('prev_secret_iv'),
  prevSecretTag: text('prev_secret_tag'),
  prevSecretExpiresAt: timestamp('prev_secret_expires_at', { withTimezone: true }),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = merchant_.table('webhook_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  endpointId: uuid('endpoint_id')
    .notNull()
    .references(() => webhookEndpoints.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').references(() => merchantEvents.id, { onDelete: 'cascade' }),
  eventType: text('event_type').notNull(),
  mode: keyMode('mode').notNull(),
  kind: webhookDeliveryKind('kind').notNull().default('event'),
  status: webhookDeliveryStatus('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastStatusCode: integer('last_status_code'),
  lastError: text('last_error'),
  lastLatencyMs: integer('last_latency_ms'),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  replayOf: uuid('replay_of'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookAttempts = merchant_.table('webhook_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  deliveryId: uuid('delivery_id')
    .notNull()
    .references(() => webhookDeliveries.id, { onDelete: 'cascade' }),
  attempt: integer('attempt').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  latencyMs: integer('latency_ms').notNull(),
  statusCode: integer('status_code'),
  error: text('error'),
  responseBody: text('response_body'),
});

// --- Invoicing (P6.5) ---------------------------------------------------------------

export const INVOICE_STATUSES = ['draft', 'open', 'partially_paid', 'paid', 'void'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
export const invoiceStatus = merchant_.enum('invoice_status', INVOICE_STATUSES);
export const invoicePaymentKind = merchant_.enum('invoice_payment_kind', ['finfusion', 'manual']);
export const MANUAL_PAYMENT_METHODS = ['cash', 'bank_transfer', 'cheque', 'other'] as const;
export type ManualPaymentMethod = (typeof MANUAL_PAYMENT_METHODS)[number];

/** A line as a template keeps it: the request's own strings, re-validated when used. */
export interface TemplateItem {
  description: string;
  quantity: string;
  unitAmount: string;
  taxRate: string;
}

export const invoiceSequences = merchant_.table(
  'invoice_sequences',
  {
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    mode: keyMode('mode').notNull(),
    lastNumber: integer('last_number').notNull().default(0),
  },
  (t) => ({ pk: primaryKey({ columns: [t.merchantId, t.mode] }) }),
);

export const invoiceTemplates = merchant_.table('invoice_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  asset: text('asset').notNull(),
  items: jsonb('items').$type<TemplateItem[]>().notNull().default([]),
  notes: text('notes'),
  footer: text('footer'),
  taxLabel: text('tax_label'),
  merchantTaxId: text('merchant_tax_id'),
  dueInDays: integer('due_in_days'),
  allowPartial: boolean('allow_partial').notNull().default(false),
  autoReminders: boolean('auto_reminders').notNull().default(true),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const invoices = merchant_.table('invoices', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  number: text('number'),
  status: invoiceStatus('status').notNull().default('draft'),
  customerId: uuid('customer_id')
    .notNull()
    .references(() => customers.id),
  templateId: uuid('template_id'),
  asset: text('asset').notNull(),
  subtotalMinor: numeric('subtotal_minor').notNull().default('0'),
  taxMinor: numeric('tax_minor').notNull().default('0'),
  totalMinor: numeric('total_minor').notNull().default('0'),
  amountPaidMinor: numeric('amount_paid_minor').notNull().default('0'),
  taxLabel: text('tax_label'),
  merchantTaxId: text('merchant_tax_id'),
  notes: text('notes'),
  footer: text('footer'),
  allowPartial: boolean('allow_partial').notNull().default(false),
  autoReminders: boolean('auto_reminders').notNull().default(true),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  publicToken: text('public_token'),
  billToName: text('bill_to_name'),
  billToEmail: text('bill_to_email'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  viewedAt: timestamp('viewed_at', { withTimezone: true }),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  overdueAt: timestamp('overdue_at', { withTimezone: true }),
  voidedAt: timestamp('voided_at', { withTimezone: true }),
  voidReason: text('void_reason'),
  remindersSent: integer('reminders_sent').array().notNull().default([]),
  lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
  nextReminderAt: timestamp('next_reminder_at', { withTimezone: true }),
  createdByKind: text('created_by_kind').notNull(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const invoiceItems = merchant_.table('invoice_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  invoiceId: uuid('invoice_id')
    .notNull()
    .references(() => invoices.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  description: text('description').notNull(),
  quantityMilli: numeric('quantity_milli').notNull(),
  unitAmountMinor: numeric('unit_amount_minor').notNull(),
  taxRateBps: integer('tax_rate_bps').notNull().default(0),
  subtotalMinor: numeric('subtotal_minor').notNull(),
  taxMinor: numeric('tax_minor').notNull(),
});

export const invoicePayments = merchant_.table('invoice_payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  invoiceId: uuid('invoice_id')
    .notNull()
    .references(() => invoices.id, { onDelete: 'cascade' }),
  kind: invoicePaymentKind('kind').notNull(),
  paymentId: uuid('payment_id'),
  amountMinor: numeric('amount_minor').notNull(),
  method: text('method'),
  reference: text('reference'),
  note: text('note'),
  paidAt: timestamp('paid_at', { withTimezone: true }).notNull(),
  recordedBy: uuid('recorded_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const invoiceActivity = merchant_.table('invoice_activity', {
  id: uuid('id').primaryKey().defaultRandom(),
  invoiceId: uuid('invoice_id')
    .notNull()
    .references(() => invoices.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  actorKind: text('actor_kind').notNull(),
  actorId: uuid('actor_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- Subscriptions (P6.6) -------------------------------------------------------------

export const PLAN_INTERVALS = ['day', 'week', 'month', 'year'] as const;
export type PlanInterval = (typeof PLAN_INTERVALS)[number];
export const planInterval = merchant_.enum('plan_interval', PLAN_INTERVALS);

export const SUBSCRIPTION_STATUSES = ['incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
export const subscriptionStatus = merchant_.enum('subscription_status', SUBSCRIPTION_STATUSES);

export const CYCLE_STATUSES = ['open', 'paid', 'failed', 'uncollectible', 'void'] as const;
export type CycleStatus = (typeof CYCLE_STATUSES)[number];
export const subscriptionCycleStatus = merchant_.enum('subscription_cycle_status', CYCLE_STATUSES);

export type ProrationBehavior = 'prorate' | 'none';

export const plans = merchant_.table('plans', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  interval: planInterval('interval').notNull(),
  intervalCount: integer('interval_count').notNull().default(1),
  trialDays: integer('trial_days').notNull().default(0),
  proration: text('proration').$type<ProrationBehavior>().notNull().default('prorate'),
  active: boolean('active').notNull().default(true),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  createdByKind: text('created_by_kind').$type<'user' | 'api_key'>().notNull(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const subscriptionSettings = merchant_.table('subscription_settings', {
  merchantId: uuid('merchant_id')
    .primaryKey()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  retryDays: integer('retry_days').array().notNull(),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const subscriptions = merchant_.table('subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  customerId: uuid('customer_id')
    .notNull()
    .references(() => customers.id),
  userId: uuid('user_id'),
  planId: uuid('plan_id')
    .notNull()
    .references(() => plans.id),
  quantity: integer('quantity').notNull().default(1),
  trialDays: integer('trial_days').notNull().default(0),
  status: subscriptionStatus('status').notNull().default('incomplete'),
  publicToken: text('public_token').notNull(),
  mandateId: uuid('mandate_id'),
  /** Signed: positive is the customer's credit, negative a small amount owed (both from plan changes). */
  balanceMinor: numeric('balance_minor').notNull().default('0'),
  billingAnchor: timestamp('billing_anchor', { withTimezone: true }),
  currentPeriodStart: timestamp('current_period_start', { withTimezone: true }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  trialStart: timestamp('trial_start', { withTimezone: true }),
  trialEnd: timestamp('trial_end', { withTimezone: true }),
  trialNoticeAt: timestamp('trial_notice_at', { withTimezone: true }),
  trialNotifiedAt: timestamp('trial_notified_at', { withTimezone: true }),
  cyclesPaid: integer('cycles_paid').notNull().default(0),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  cancelRequestedBy: text('cancel_requested_by').$type<'customer' | 'merchant'>(),
  cancelReason: text('cancel_reason'),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endedReason: text('ended_reason').$type<'customer' | 'merchant' | 'dunning' | 'incomplete_expired'>(),
  pendingPlanId: uuid('pending_plan_id'),
  pendingQuantity: integer('pending_quantity'),
  nextBillingAt: timestamp('next_billing_at', { withTimezone: true }),
  incompleteExpiresAt: timestamp('incomplete_expires_at', { withTimezone: true }),
  pastDueSince: timestamp('past_due_since', { withTimezone: true }),
  description: text('description'),
  metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
  createdByKind: text('created_by_kind').$type<'user' | 'api_key'>().notNull(),
  createdBy: uuid('created_by'),
  startedAt: timestamp('started_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const subscriptionCycles = merchant_.table('subscription_cycles', {
  id: uuid('id').primaryKey().defaultRandom(),
  subscriptionId: uuid('subscription_id')
    .notNull()
    .references(() => subscriptions.id, { onDelete: 'cascade' }),
  merchantId: uuid('merchant_id').notNull(),
  mode: keyMode('mode').notNull(),
  kind: text('kind').$type<'cycle' | 'proration'>().notNull(),
  number: integer('number'),
  planId: uuid('plan_id').notNull(),
  quantity: integer('quantity').notNull(),
  resetsPeriod: boolean('resets_period').notNull().default(false),
  asset: text('asset').notNull(),
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
  periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  balanceAppliedMinor: numeric('balance_applied_minor').notNull().default('0'),
  dueMinor: numeric('due_minor').notNull(),
  status: subscriptionCycleStatus('status').notNull().default('open'),
  attempts: integer('attempts').notNull().default(0),
  firstFailedAt: timestamp('first_failed_at', { withTimezone: true }),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
  lastFailureCode: text('last_failure_code'),
  lastFailureMessage: text('last_failure_message'),
  paymentId: uuid('payment_id'),
  lastPaymentId: uuid('last_payment_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});

export const subscriptionActivity = merchant_.table('subscription_activity', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Identity: the order entries were written in, which `created_at` cannot give within one transaction. */
  seq: bigint('seq', { mode: 'number' }),
  subscriptionId: uuid('subscription_id')
    .notNull()
    .references(() => subscriptions.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  actorKind: text('actor_kind').notNull(),
  actorId: uuid('actor_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- Settlement (P6.7) ----------------------------------------------------------------

export const settlementStatus = merchant_.enum('settlement_status', ['pending', 'completed']);
export const WITHDRAWAL_STATUSES = ['processing', 'succeeded', 'failed'] as const;
export const withdrawalStatus = merchant_.enum('withdrawal_status', WITHDRAWAL_STATUSES);

export const settlements = merchant_.table('settlements', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  asset: text('asset').notNull(),
  runDay: numeric('run_day').notNull(),
  trigger: text('trigger').$type<'schedule' | 'test'>().notNull().default('schedule'),
  status: settlementStatus('status').notNull().default('pending'),
  paymentCount: integer('payment_count').notNull().default(0),
  releaseCount: integer('release_count').notNull().default(0),
  grossMinor: numeric('gross_minor').notNull().default('0'),
  feesMinor: numeric('fees_minor').notNull().default('0'),
  reserveHeldMinor: numeric('reserve_held_minor').notNull().default('0'),
  adjustmentsMinor: numeric('adjustments_minor').notNull().default('0'),
  settledMinor: numeric('settled_minor').notNull().default('0'),
  recoveredLossesMinor: numeric('recovered_losses_minor').notNull().default('0'),
  recoveredFeesMinor: numeric('recovered_fees_minor').notNull().default('0'),
  reserveReleasedMinor: numeric('reserve_released_minor').notNull().default('0'),
  netMinor: numeric('net_minor').notNull().default('0'),
  entryId: uuid('entry_id'),
  daySeconds: integer('day_seconds').notNull(),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const merchantDebts = merchant_.table('merchant_debts', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  asset: text('asset').notNull(),
  kind: text('kind').$type<'dispute_loss' | 'dispute_fee'>().notNull(),
  sourceId: uuid('source_id').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  recoveredMinor: numeric('recovered_minor').notNull().default('0'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  recoveredAt: timestamp('recovered_at', { withTimezone: true }),
});

export const debtRecoveries = merchant_.table(
  'debt_recoveries',
  {
    settlementId: uuid('settlement_id').notNull(),
    debtId: uuid('debt_id').notNull(),
    amountMinor: numeric('amount_minor').notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.settlementId, t.debtId] }) }),
);

export const withdrawals = merchant_.table('withdrawals', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  ownerUserId: uuid('owner_user_id').notNull(),
  requestedBy: uuid('requested_by').notNull(),
  status: withdrawalStatus('status').notNull().default('processing'),
  entryId: uuid('entry_id'),
  failureCode: text('failure_code'),
  failureMessage: text('failure_message'),
  customerSide: text('customer_side').$type<'pending' | 'done' | 'none'>().notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

// --- Disputes (P6.8) ---------------------------------------------------------------

export const DISPUTE_STATES = ['open', 'evidence', 'review', 'won', 'lost', 'withdrawn'] as const;
export type DisputeState = (typeof DISPUTE_STATES)[number];
export const disputeState = merchant_.enum('dispute_state', DISPUTE_STATES);
export const ACTIVE_DISPUTE_STATES: readonly DisputeState[] = ['open', 'evidence', 'review'];

export type DisputeMoneyState = 'freezing' | 'frozen' | 'releasing' | 'repaying' | 'done';
export type DisputeDecider = 'platform' | 'merchant' | 'customer' | 'deadline';

export const disputes = merchant_.table('disputes', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  mode: keyMode('mode').notNull(),
  paymentId: uuid('payment_id').notNull(),
  customerUserId: uuid('customer_user_id'),
  source: text('source').$type<'customer' | 'chargeback'>().notNull(),
  chargebackId: uuid('chargeback_id'),
  cardLegDone: boolean('card_leg_done').notNull().default(false),
  reasonCode: text('reason_code').notNull(),
  reason: text('reason').notNull(),
  state: disputeState('state').notNull().default('open'),
  method: paymentMethod('method').notNull(),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  feeBackMinor: numeric('fee_back_minor').notNull().default('0'),
  frozenReserveMinor: numeric('frozen_reserve_minor').notNull().default('0'),
  frozenPendingMinor: numeric('frozen_pending_minor').notNull().default('0'),
  frozenSettledMinor: numeric('frozen_settled_minor').notNull().default('0'),
  unfrozenMinor: numeric('unfrozen_minor').notNull().default('0'),
  releasedReserveMinor: numeric('released_reserve_minor'),
  releasedPendingMinor: numeric('released_pending_minor'),
  releasedSettledMinor: numeric('released_settled_minor'),
  disputeFeeMinor: numeric('dispute_fee_minor').notNull().default('0'),
  feePaidMinor: numeric('fee_paid_minor').notNull().default('0'),
  freezeEntryId: uuid('freeze_entry_id'),
  releaseEntryId: uuid('release_entry_id'),
  lossEntryId: uuid('loss_entry_id'),
  feeEntryId: uuid('fee_entry_id'),
  customerSide: text('customer_side').$type<'none' | 'pending' | 'done'>().notNull().default('none'),
  moneyState: text('money_state').$type<DisputeMoneyState>().notNull().default('freezing'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  lastError: text('last_error'),
  evidenceDueAt: timestamp('evidence_due_at', { withTimezone: true }).notNull(),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  decidedBy: text('decided_by').$type<DisputeDecider>(),
  decidedByUser: uuid('decided_by_user'),
  decisionNote: text('decision_note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});

export type DisputeParty = 'merchant' | 'customer' | 'platform' | 'system';

export const disputeItems = merchant_.table('dispute_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Identity, as on subscription_activity: the thread's order, which `created_at` cannot give within one transaction. */
  seq: bigint('seq', { mode: 'number' }),
  disputeId: uuid('dispute_id').notNull(),
  party: text('party').$type<DisputeParty>().notNull(),
  kind: text('kind').$type<'state' | 'message' | 'file'>().notNull(),
  body: text('body'),
  fileKey: text('file_key'),
  fileName: text('file_name'),
  contentType: text('content_type'),
  sizeBytes: integer('size_bytes'),
  stateFrom: disputeState('state_from'),
  stateTo: disputeState('state_to'),
  actorId: uuid('actor_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const apiIdempotency = merchant_.table(
  'api_idempotency',
  {
    merchantId: uuid('merchant_id').notNull(),
    mode: keyMode('mode').notNull(),
    route: text('route').notNull(),
    key: text('key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.merchantId, t.mode, t.route, t.key] }) }),
);

// --- Audit and outbox --------------------------------------------------------

export const auditLog = merchant_.table('audit_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantId: uuid('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  actorKind: text('actor_kind').notNull(),
  actorId: uuid('actor_id'),
  action: text('action').notNull(),
  target: text('target'),
  detail: jsonb('detail').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const outbox = merchant_.table(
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
  (t) => ({ pendingIdx: index('merchant_outbox_pending_idx').on(t.publishedAt, t.createdAt) }),
);

export const schema = {
  merchants,
  merchantUbos,
  merchantMembers,
  merchantInvites,
  notificationPrefs,
  apiKeys,
  apiRequestNonces,
  customers,
  paymentMandates,
  checkoutSessions,
  payments,
  refunds,
  orders,
  paymentLinks,
  paymentButtons,
  checkoutSettings,
  merchantEvents,
  webhookEndpoints,
  webhookDeliveries,
  webhookAttempts,
  invoiceSequences,
  invoiceTemplates,
  invoices,
  invoiceItems,
  invoicePayments,
  invoiceActivity,
  plans,
  subscriptionSettings,
  subscriptions,
  subscriptionCycles,
  subscriptionActivity,
  settlements,
  merchantDebts,
  debtRecoveries,
  withdrawals,
  disputes,
  disputeItems,
  apiIdempotency,
  auditLog,
  outbox,
};
