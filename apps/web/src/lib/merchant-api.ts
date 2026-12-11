'use client';

import { api, fetchDocument } from './api';
import type { Page } from './page';

/**
 * The merchant portal's client (P6.10; ADR-016): every `/merchants/:id/…` route
 * the 34 portal screens call, typed from the responses the merchant service
 * actually sends — captured from the live service rather than written from
 * memory, which is how the P4.10 client ended up declaring fields no service had.
 *
 * ## Request bodies are written out here, on purpose
 *
 * Every POST/PATCH/PUT below passes either an inline object or a parameter
 * typed with an inline type literal. That is the shape
 * `scripts/verify-client-contracts.mjs` can read, and that gate is the only
 * thing checking these bodies against the service's DTOs (`*.dto.ts`) — a
 * body typed through a named interface would be skipped as "cannot resolve",
 * and a field the DTO refuses would 400 at runtime with green tests.
 *
 * ## Mode is a query parameter, never a default
 *
 * Every acquiring route answers test data unless told `?mode=live`. A screen
 * that forgot the parameter would show a live merchant their test payments as if
 * they were real, so every function that has a mode takes it explicitly.
 */

export type Mode = 'test' | 'live';
export type Role = 'owner' | 'admin' | 'developer' | 'finance' | 'support' | 'cashier' | 'viewer';
export type Permission =
  | 'merchant:read'
  | 'settings:write'
  | 'kyb:manage'
  | 'team:manage'
  | 'audit:read'
  | 'payments:read'
  | 'payments:refund'
  | 'orders:write'
  | 'customers:read'
  | 'customers:write'
  | 'checkout:manage'
  | 'pos:operate'
  | 'invoices:read'
  | 'invoices:write'
  | 'subscriptions:read'
  | 'subscriptions:write'
  | 'finance:read'
  | 'balance:withdraw'
  | 'disputes:read'
  | 'disputes:respond'
  | 'developers:manage';

export type KybStatus = 'not_started' | 'draft' | 'in_review' | 'more_info' | 'approved' | 'rejected';
export type BusinessType = 'individual' | 'sole_proprietor' | 'partnership' | 'company' | 'nonprofit';
export type KybDocument = 'incorporation' | 'ubo_declaration' | 'director_id';
export type Method = 'wallet' | 'card';

// --- Merchants, KYB, team ----------------------------------------------------------------------

export interface MerchantSummary {
  id: string;
  displayName: string;
  country: string;
  defaultAsset: string;
  brandColor: string;
  status: 'active' | 'suspended';
  kybStatus: KybStatus;
  liveEnabled: boolean;
  role: Role;
}

export interface Ubo {
  id: string;
  fullName: string;
  ownershipPct: number;
  nationality: string;
  isDirector: boolean;
}

export interface Merchant {
  id: string;
  displayName: string;
  legalName: string | null;
  businessType: BusinessType | null;
  country: string;
  mcc: string | null;
  website: string | null;
  description: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  statementDescriptor: string | null;
  defaultAsset: string;
  brandColor: string;
  vatNumber: string | null;
  status: 'active' | 'suspended';
  kyb: { status: KybStatus; reason: string | null; submittedAt: string | null; decidedAt: string | null };
  liveEnabled: boolean;
  liveEnabledAt: string | null;
  createdAt: string;
  role: Role;
  permissions: Permission[];
  ubos: Ubo[];
}

export interface RoleInfo {
  role: Role;
  description: string;
  permissions: Permission[];
  invitable: boolean;
}

export interface Kyb {
  status: KybStatus;
  reason: string | null;
  caseId: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  liveEnabled: boolean;
  requiredDocuments: KybDocument[];
  documents: Array<{ docType: KybDocument; qualityOk: boolean; uploadedAt: string }>;
  ubos: Ubo[];
  checklist: { details: string[]; owners: string[]; documents: KybDocument[]; complete: boolean };
}

export interface Member {
  userId: string;
  displayName: string;
  role: Role;
  since: string;
  isYou: boolean;
}

export interface Invite {
  id: string;
  invitee: { userId: string | null; label: string; displayName: string };
  role: Role;
  status: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
  createdAt: string;
  expiresAt: string;
}

export interface MyInvite {
  id: string;
  merchantId: string;
  businessName: string;
  brandColor: string;
  role: Role;
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
}

export interface AlertPref {
  key: string;
  label: string;
  enabled: boolean;
  default: boolean;
}

export interface AuditEntry {
  id: string;
  action: string;
  target: string | null;
  detail: Record<string, unknown>;
  actor: { kind: 'user' | 'api_key' | 'system'; id: string | null; name: string | null };
  at: string;
}

// --- Acquiring -----------------------------------------------------------------------------------

export type PaymentStatus = 'processing' | 'requires_action' | 'succeeded' | 'failed' | 'canceled';
export type PaymentSource = 'checkout' | 'api' | 'link' | 'button' | 'pos' | 'invoice' | 'subscription';

export interface Refund {
  id: string;
  mode: Mode;
  paymentId: string;
  asset: string;
  status: 'processing' | 'succeeded' | 'failed';
  amount: string;
  feeReturned: string;
  drawnFrom: { reserve: string; pending: string; settled: string };
  reason: string | null;
  failure: { code: string; message: string } | null;
  createdAt: string;
  succeededAt: string | null;
}

export interface Customer {
  id: string;
  mode: Mode;
  email: string | null;
  name: string | null;
  phone: string | null;
  externalRef: string | null;
  finfusionAccount: boolean;
  metadata: Record<string, string>;
  createdAt: string;
}

export interface Payment {
  id: string;
  mode: Mode;
  status: PaymentStatus;
  method: Method;
  source: PaymentSource;
  initiatedBy: 'customer' | 'merchant';
  asset: string;
  amount: string;
  fee: string;
  reserve: string;
  net: string;
  refunded: string;
  disputed: string;
  refundable: string;
  refundStatus: 'none' | 'partial' | 'full';
  description: string | null;
  orderReference: string | null;
  metadata: Record<string, string>;
  customerId: string | null;
  sessionId: string | null;
  mandateId: string | null;
  card: { last4: string; scheme: string; threeDs: boolean } | null;
  failure: { code: string; message: string } | null;
  settleAfter: string | null;
  reserveReleaseAfter: string | null;
  settledAt: string | null;
  settlementId: string | null;
  reserveReleasedAt: string | null;
  reserveReleaseId: string | null;
  createdAt: string;
  succeededAt: string | null;
}

export interface PaymentDetail extends Payment {
  refunds: Refund[];
  orderId: string | null;
  customer: Customer | null;
  settlementDaySeconds: number;
}

export interface LineItem {
  name: string;
  quantity: number;
  unitAmount: string;
  amount: string;
}

export interface Order {
  id: string;
  mode: Mode;
  reference: string | null;
  paymentId: string;
  sessionId: string | null;
  customerId: string | null;
  asset: string;
  amount: string;
  lineItems: LineItem[];
  fulfillmentStatus: 'unfulfilled' | 'fulfilled' | 'canceled';
  fulfilledAt: string | null;
  notes: Array<{ at: string; text: string; byUserId: string | null }>;
  createdAt: string;
}

export interface OrderDetail extends Order {
  payment: Payment;
  customer: Customer | null;
  refunds: Refund[];
}

export interface Mandate {
  id: string;
  mode: Mode;
  customerId: string;
  method: Method;
  card: { last4: string | null; scheme: string | null; expMonth: number | null; expYear: number | null } | null;
  status: 'active' | 'revoked';
  /** `payment` — saved at a checkout; `setup` — granted without one, for a free trial. */
  createdVia: 'payment' | 'setup';
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

export interface CheckoutSession {
  id: string;
  mode: Mode;
  status: 'open' | 'processing' | 'requires_action' | 'completed' | 'expired' | 'canceled';
  source: PaymentSource;
  url: string;
  asset: string;
  amount: string;
  description: string | null;
  lineItems: LineItem[];
  orderReference: string | null;
  customerId: string | null;
  allowedMethods: Method[];
  savePaymentMethod: boolean;
  successUrl: string | null;
  cancelUrl: string | null;
  metadata: Record<string, string>;
  paymentId: string | null;
  lastError: { code: string; message: string } | null;
  expiresAt: string;
  createdAt: string;
  completedAt: string | null;
}

export interface PaymentLink {
  id: string;
  mode: Mode;
  kind: 'link' | 'static_qr';
  slug: string;
  url: string;
  title: string | null;
  description: string | null;
  asset: string;
  amount: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  allowedMethods: Method[];
  active: boolean;
  maxUses: number | null;
  uses: number;
  expiresAt: string | null;
  successUrl: string | null;
  createdAt: string;
}

export type ButtonLabel = 'pay' | 'buy' | 'donate' | 'checkout' | 'book';

export interface PayButton {
  id: string;
  mode: Mode;
  name: string;
  label: ButtonLabel;
  description: string | null;
  asset: string;
  amount: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  allowedMethods: Method[];
  allowedOrigins: string[];
  style: { color?: 'brand' | 'black' | 'white' | 'blue'; shape?: 'rect' | 'pill'; size?: 'small' | 'medium' | 'large' };
  successUrl: string | null;
  active: boolean;
  embed: string;
  createdAt: string;
}

export interface CheckoutSettings {
  logoUrl: string | null;
  accentColor: string | null;
  defaultMethods: Method[];
  sessionTtlMinutes: number;
  collectEmail: boolean;
  customMessage: string | null;
  termsUrl: string | null;
  updatedAt: string | null;
  settlementDaySeconds: number;
}

export interface OverviewCurrency {
  asset: string;
  tpv: string;
  payments: number;
  failed: number;
  successRate: number | null;
  averageTicket: string | null;
  fees: string;
  net: string;
  refunded: string;
  series: Array<{ date: string; tpv: string; payments: number }>;
  byMethod: Array<{ method: Method; payments: number; tpv: string }>;
  bySource: Array<{ source: PaymentSource; payments: number; tpv: string }>;
}

export interface Overview {
  mode: Mode;
  days: 7 | 30 | 90;
  from: string;
  to: string;
  currencies: OverviewCurrency[];
  newCustomers: number;
  recentPayments: Payment[];
}

// --- Developers --------------------------------------------------------------------------------

export type ApiPermission =
  | 'checkout:write'
  | 'payments:read'
  | 'payments:write'
  | 'refunds:write'
  | 'customers:read'
  | 'customers:write'
  | 'invoices:read'
  | 'invoices:write'
  | 'subscriptions:read'
  | 'subscriptions:write'
  | 'settlements:read'
  | 'disputes:read';

export interface ApiKey {
  id: string;
  name: string;
  mode: Mode;
  keyId: string;
  secretHint: string;
  permissions: ApiPermission[];
  ipAllowlist: string[];
  status: 'active' | 'rotated' | 'revoked' | 'expired';
  expiresAt: string | null;
  rotatedTo: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
}

export interface ApiKeyWithSecret extends ApiKey {
  /** Present in the create and rotate answers only — shown once, never again. */
  secret: string;
}

export interface ApiKeyRules {
  permissions: ApiPermission[];
  presets: Record<'full' | 'checkout' | 'read_only', ApiPermission[]>;
  signing: { toleranceSeconds: number; rateLimitPerMinute: number };
}

export interface WebhookEndpoint {
  id: string;
  mode: Mode;
  url: string;
  description: string | null;
  events: string[];
  allEvents: boolean;
  status: 'enabled' | 'disabled';
  health: 'new' | 'healthy' | 'degraded' | 'failing';
  secretHint: string;
  previousSecretExpiresAt: string | null;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  disabledAt: string | null;
  last24h: { succeeded: number; pending: number; dead: number; failedAttempts: number };
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDelivery {
  id: string;
  endpointId: string;
  endpointUrl: string;
  eventId: string | null;
  eventType: string;
  mode: Mode;
  kind: 'event' | 'test' | 'replay' | 'resend';
  status: 'pending' | 'succeeded' | 'dead' | 'canceled';
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  deliveredAt: string | null;
  replayOf: string | null;
  createdAt: string;
}

export interface WebhookDeliveryDetail extends WebhookDelivery {
  request: { url: string; body: string };
  attemptLog: Array<{ attempt: number; startedAt: string; latencyMs: number; statusCode: number | null; error: string | null; responseBody: string | null }>;
}

export interface EventType {
  type: string;
  group: string;
  description: string;
}

export interface MerchantEvent {
  id: string;
  type: string;
  mode: Mode;
  objectId: string;
  data: Record<string, unknown>;
  createdAt: string;
  deliveries: { succeeded: number; pending: number; dead: number; canceled: number };
}

// --- Invoicing ----------------------------------------------------------------------------------

export type InvoiceStatus = 'draft' | 'open' | 'partially_paid' | 'paid' | 'void';

export interface InvoiceItem {
  id?: string;
  description: string;
  quantity: string;
  unitAmount: string;
  /** A percentage such as "17" or "16.5"; "0" for no tax. */
  taxRate: string | null;
  subtotal?: string;
  tax?: string;
  total?: string;
}

export interface InvoiceTimelineEntry {
  id: string;
  type: string;
  detail: Record<string, unknown>;
  actor: { kind: string; id: string | null };
  at: string;
}

export interface Invoice {
  id: string;
  mode: Mode;
  number: string | null;
  status: InvoiceStatus;
  overdue: boolean;
  customer: { id: string; name: string | null; email: string | null; finfusionAccount: boolean } | null;
  asset: string;
  items: InvoiceItem[];
  subtotal: string;
  tax: string;
  taxLabel: string | null;
  total: string;
  amountPaid: string;
  amountDue: string;
  overpaid: string | null;
  allowPartial: boolean;
  autoReminders: boolean;
  merchantTaxId: string | null;
  notes: string | null;
  footer: string | null;
  dueAt: string | null;
  sentAt: string | null;
  viewedAt: string | null;
  paidAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  remindersSent: number;
  lastReminderAt: string | null;
  nextReminderAt: string | null;
  url: string | null;
  templateId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceDetail extends Invoice {
  payments: Array<{
    id: string;
    /** `finfusion` — paid through the invoice's link; `manual` — recorded by the business (cash, a transfer). */
    kind: 'finfusion' | 'manual';
    paymentId: string | null;
    amount: string;
    refunded: string | null;
    /** `finfusion` for a link payment; the recorded method for a manual one. */
    method: string | null;
    reference: string | null;
    note: string | null;
    paidAt: string;
  }>;
  timeline: InvoiceTimelineEntry[];
}

export interface InvoiceTemplate {
  id: string;
  name: string;
  asset: string;
  items: Array<{ description: string; quantity: string; unitAmount: string; taxRate: string | null }>;
  notes: string | null;
  footer: string | null;
  taxLabel: string | null;
  merchantTaxId: string | null;
  dueInDays: number | null;
  allowPartial: boolean;
  autoReminders: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceSummary {
  asset: string;
  outstanding: { count: number; amount: string };
  overdue: { count: number; amount: string };
  paidLast30Days: string;
  drafts: number;
}

// --- Subscriptions --------------------------------------------------------------------------------

export type PlanInterval = 'day' | 'week' | 'month' | 'year';
export type SubscriptionStatus = 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled';

export interface Plan {
  id: string;
  mode: Mode;
  name: string;
  description: string | null;
  asset: string;
  amount: string;
  interval: PlanInterval;
  intervalCount: number;
  trialDays: number;
  proration: 'prorate' | 'none';
  active: boolean;
  metadata: Record<string, string>;
  subscribers: number;
  createdAt: string;
  updatedAt: string;
}

export interface Subscription {
  id: string;
  mode: Mode;
  status: SubscriptionStatus;
  customerId: string;
  customer: { id: string; name: string | null; email: string | null; finfusionAccount: boolean } | null;
  plan: { id: string; name: string; interval: PlanInterval; intervalCount: number; amount: string };
  quantity: number;
  asset: string;
  amount: string;
  trialDays: number;
  mandateId: string | null;
  balance: string;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  trialStart: string | null;
  trialEnd: string | null;
  cyclesPaid: number;
  cancelAtPeriodEnd: boolean;
  cancelRequestedBy: string | null;
  cancelReason: string | null;
  canceledAt: string | null;
  endedAt: string | null;
  endedReason: string | null;
  pendingChange: { planId: string; planName: string | null; quantity: number | null } | null;
  pastDueSince: string | null;
  upcoming: { at: string; amount: string; retry: boolean } | null;
  dunning: {
    cycleId: string;
    amountDue: string;
    attempts: number;
    nextRetryAt: string | null;
    lastFailure: { code: string; message: string | null } | null;
  } | null;
  url: string | null;
  incompleteExpiresAt: string | null;
  description: string | null;
  metadata: Record<string, string>;
  startedAt: string | null;
  createdAt: string;
}

export interface SubscriptionCycle {
  id: string;
  kind: string;
  number: number;
  planId: string;
  quantity: number;
  periodStart: string;
  periodEnd: string;
  amount: string;
  /** Credit used (positive) or carried debt added (negative). */
  balanceApplied: string;
  amountDue: string;
  status: 'open' | 'paid' | 'uncollectible' | 'void' | 'trial';
  attempts: number;
  nextRetryAt: string | null;
  lastFailure: { code: string; message: string | null } | null;
  paymentId: string | null;
  createdAt: string;
  paidAt: string | null;
  closedAt: string | null;
}

export interface SubscriptionDetail extends Subscription {
  paymentMethod: Mandate | null;
  cycles: SubscriptionCycle[];
  payments: Array<{ id: string; status: PaymentStatus; amount: string; cycleId: string | null; failure: { code: string; message: string | null } | null; createdAt: string }>;
  timeline: InvoiceTimelineEntry[];
}

export interface SubscriptionSummary {
  counts: Record<SubscriptionStatus, number>;
  data: Array<{
    asset: string;
    mrr: string;
    active: number;
    trialing: number;
    pastDue: number;
    atRisk: { count: number; amount: string };
    last30Days: { started: number; ended: number; endedUnpaid: number };
  }>;
}

export interface DunningSettings {
  retryDays: number[];
  finalAction: 'cancel';
  dayLengthSeconds: number;
  updatedAt: string | null;
}

export interface Dunning extends Page<Subscription> {
  schedule: DunningSettings;
  last30Days: Array<{ asset: string; recovered: { count: number; amount: string }; lost: { count: number; amount: string } }>;
}

// --- Settlement -----------------------------------------------------------------------------------

export interface Settlement {
  id: string;
  mode: Mode;
  asset: string;
  status: 'pending' | 'posting' | 'completed' | 'failed';
  trigger: 'schedule' | 'test' | 'manual';
  runDate: string;
  paymentCount: number;
  releaseCount: number;
  gross: string;
  fees: string;
  reserveHeld: string;
  adjustments: string;
  settled: string;
  recovered: { total: string; disputeLosses: string; disputeFees: string };
  reserveReleased: string;
  net: string;
  entryId: string | null;
  daySeconds: number;
  accelerated: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface SettlementDetail extends Settlement {
  payments: {
    data: Array<{
      paymentId: string;
      method: Method;
      source: PaymentSource;
      orderReference: string | null;
      description: string | null;
      paidAt: string;
      gross: string;
      fee: string;
      reserveHeld: string;
      adjustments: string;
      settled: string;
    }>;
    total: number;
    truncated: boolean;
  };
  releases: { data: Array<{ paymentId: string; amount: string; paidAt?: string }>; total: number; truncated: boolean };
  recoveries: Array<{ kind: string; amount: string; reference?: string }>;
}

export interface BalanceCurrency {
  asset: string;
  source: 'ledger' | 'sandbox';
  available: string;
  withdrawable: string;
  pending: string;
  reserve: string;
  disputed: string;
  withdrawing: string;
  owed: {
    total: string;
    debts: Array<{ id: string; kind: string; sourceId: string | null; asset: string; amount: string; recovered: string; outstanding: string; createdAt: string; recoveredAt: string | null }>;
  };
  settling: Array<{ on: string; payments: number; amount: string }>;
  releasing: Array<{ on: string; payments: number; amount: string }>;
  /** Live only: the ledger against the payments behind it. */
  reconciliation: {
    status: 'ok' | 'mismatch' | 'in_flight';
    inFlight: number;
    pending: { ledger: string; payments: string };
    reserve: { ledger: string; payments: string };
  } | null;
  asOf: string;
}

export interface Balance {
  mode: Mode;
  daySeconds: number;
  accelerated: boolean;
  nextRunAt: string | null;
  balances: BalanceCurrency[];
}

export interface Withdrawal {
  id: string;
  mode: Mode;
  asset: string;
  amount: string;
  status: 'processing' | 'succeeded' | 'failed';
  /** Always the owner's own FinFusion wallet (S29). */
  destination: 'owner_wallet';
  requestedBy: string;
  entryId: string | null;
  failure: { code: string; message: string | null } | null;
  createdAt: string;
  completedAt: string | null;
}

export interface Statement {
  mode: Mode;
  period: { from: string; to: string };
  business: { name: string; legalName: string | null; vatNumber: string | null; country: string };
  currencies: Array<{
    asset: string;
    sales: { payments: number; gross: string; byMethod: Array<{ method: Method; rate: string; payments: number; gross: string; fees: string }> };
    refunds: { count: number; amount: string; feesReturned: string };
    fees: { charged: string; returned: string; net: string };
    reserve: { held: string; released: string };
    settlements: { runs: number; settled: string; recovered: string; reserveReleased: string; net: string };
    withdrawals: { count: number; amount: string };
    vat: {
      invoiced: { invoices: number; byRate: Array<{ rate: string; taxable: string; tax: string }>; taxable: string; tax: string };
      otherSales: { payments: number; gross: string };
      platformFees: { net: string; taxItemised: string };
    };
  }>;
  generatedAt: string;
}

// --- Disputes --------------------------------------------------------------------------------------

export type DisputeState = 'open' | 'evidence' | 'review' | 'won' | 'lost' | 'withdrawn';

export interface DisputeMoney {
  frozen: string;
  frozenFrom: { reserve: string; pending: string; settled: string };
  feeBack: string;
  unfrozen: string;
  /** Where the freeze went back to once decided for the business (S27), bucket by bucket. */
  releasedTo: { reserve: string; pending: string; settled: string } | null;
  repaid: string;
  disputeFee: string;
  disputeFeePaid: string;
  state: 'freezing' | 'frozen' | 'releasing' | 'repaying' | 'done';
}

export interface Dispute {
  id: string;
  mode: Mode;
  paymentId: string;
  source: 'customer' | 'chargeback';
  reasonCode: string;
  reason: string;
  state: DisputeState;
  active: boolean;
  method: Method;
  asset: string;
  amount: string;
  evidenceDueAt: string;
  submittedAt: string | null;
  outcome: DisputeState | null;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
  money: DisputeMoney;
}

export interface DisputeThreadItem {
  id: string;
  party: 'customer' | 'merchant' | 'platform' | 'system';
  kind: 'message' | 'file' | 'state';
  body: string | null;
  file: { name: string; contentType: string; size: number } | null;
  state: { from: DisputeState | null; to: DisputeState } | null;
  createdAt: string;
}

export interface DisputeDetail extends Dispute {
  merchant: { id: string; name: string };
  payment: {
    id: string;
    amount: string;
    method: Method;
    description: string | null;
    orderReference: string | null;
    paidAt: string;
    card: { last4: string; scheme: string } | null;
  };
  thread: DisputeThreadItem[];
  actions: Array<'respond' | 'upload' | 'submit' | 'accept'>;
}

export interface DisputeSummary {
  data: Array<{
    asset: string;
    active: number;
    atRisk: string;
    dueSoon: number;
    last90Days: { won: number; lost: number; winRate: number | null; lostAmount: string; disputeFees: string };
  }>;
  evidenceDays: number;
  daySeconds: number;
}

// --- Account (auth, notifications) -----------------------------------------------------------------

export interface AuthSession {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface Notification {
  id: string;
  category: string;
  title: string;
  body: string;
  data: Record<string, unknown> | null;
  read: boolean;
  createdAt: string;
}

// --- The calls --------------------------------------------------------------------------------------

/** `?a=1&b=2` from the defined values only — an empty filter is no filter. */
export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : '';
}

/** A fresh Idempotency-Key, so a double click or a retried request is one withdrawal, not two. */
export function idemKey(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return `${prefix}-${rand}`;
}

export interface ListQuery {
  limit?: number;
  cursor?: string | null;
}

export const merchantApi = {
  // Merchants and KYB
  list: () => api.get<Page<MerchantSummary>>('/merchants'),
  create: (body: { displayName: string; country: string; defaultAsset?: string }) => api.post<Merchant>('/merchants', body),
  get: (m: string) => api.get<Merchant>(`/merchants/${m}`),
  update: (
    m: string,
    body: {
      displayName?: string;
      legalName?: string;
      businessType?: BusinessType;
      country?: string;
      mcc?: string;
      website?: string;
      description?: string;
      supportEmail?: string;
      supportPhone?: string;
      statementDescriptor?: string;
      defaultAsset?: string;
      brandColor?: string;
      vatNumber?: string;
    },
  ) => api.patch<Merchant>(`/merchants/${m}`, body),
  roles: () => api.get<Page<RoleInfo>>('/merchants/roles'),
  setOwners: (m: string, body: { ubos: Array<{ fullName: string; ownershipPct: number; nationality: string; isDirector: boolean }> }) =>
    api.put<Page<Ubo>>(`/merchants/${m}/owners`, body),
  kyb: (m: string) => api.get<Kyb>(`/merchants/${m}/kyb`),
  kybDocument: (m: string, body: { docType: KybDocument; storageKey: string }) => api.post<Kyb>(`/merchants/${m}/kyb/documents`, body),
  kybSubmit: (m: string) => api.post<Kyb>(`/merchants/${m}/kyb/submit`, {}),

  // Team
  members: (m: string) => api.get<Page<Member>>(`/merchants/${m}/members`),
  changeRole: (m: string, userId: string, body: { role: Role }) => api.patch<Member>(`/merchants/${m}/members/${userId}`, body),
  removeMember: (m: string, userId: string) => api.del<void>(`/merchants/${m}/members/${userId}`),
  invites: (m: string) => api.get<Page<Invite>>(`/merchants/${m}/invites`),
  invite: (m: string, body: { handle: string; role: Role }) => api.post<Invite>(`/merchants/${m}/invites`, body),
  revokeInvite: (m: string, inviteId: string) => api.del<void>(`/merchants/${m}/invites/${inviteId}`),
  myInvites: () => api.get<Page<MyInvite>>('/merchant-invites'),
  acceptInvite: (id: string) => api.post<{ merchantId: string }>(`/merchant-invites/${id}/accept`, {}),
  declineInvite: (id: string) => api.post<void>(`/merchant-invites/${id}/decline`, {}),
  prefs: (m: string) => api.get<Page<AlertPref>>(`/merchants/${m}/notification-prefs`),
  setPrefs: (m: string, body: { prefs: Array<{ key: string; enabled: boolean }> }) => api.put<Page<AlertPref>>(`/merchants/${m}/notification-prefs`, body),
  audit: (m: string, q: ListQuery = {}) => api.get<Page<AuditEntry>>(`/merchants/${m}/audit${qs({ limit: q.limit, cursor: q.cursor })}`),

  // Dashboard and payments
  overview: (m: string, mode: Mode, days: 7 | 30 | 90) => api.get<Overview>(`/merchants/${m}/overview${qs({ mode, days })}`),
  payments: (
    m: string,
    mode: Mode,
    q: ListQuery & { status?: string; method?: string; source?: string; search?: string; customerId?: string; from?: string; to?: string } = {},
  ) => api.get<Page<Payment>>(`/merchants/${m}/payments${qs({ mode, ...q })}`),
  payment: (m: string, mode: Mode, id: string) => api.get<PaymentDetail>(`/merchants/${m}/payments/${id}${qs({ mode })}`),
  /** `idempotencyKey` is required (doc 12 §2): the same key and body is the same refund, however often it is sent. */
  refund: (m: string, mode: Mode, paymentId: string, body: { amount?: string; reason?: string }, idempotencyKey: string) =>
    api.post<Refund>(`/merchants/${m}/payments/${paymentId}/refunds?mode=${mode}`, body, true, { 'idempotency-key': idempotencyKey }),
  refunds: (m: string, mode: Mode, q: ListQuery & { status?: string } = {}) => api.get<Page<Refund>>(`/merchants/${m}/refunds${qs({ mode, ...q })}`),
  orders: (m: string, mode: Mode, q: ListQuery & { fulfillment?: string; search?: string } = {}) =>
    api.get<Page<Order>>(`/merchants/${m}/orders${qs({ mode, ...q })}`),
  order: (m: string, mode: Mode, id: string) => api.get<OrderDetail>(`/merchants/${m}/orders/${id}${qs({ mode })}`),
  fulfil: (m: string, mode: Mode, id: string, body: { status: 'unfulfilled' | 'fulfilled' | 'canceled' }) =>
    api.post<OrderDetail>(`/merchants/${m}/orders/${id}/fulfillment?mode=${mode}`, body),
  orderNote: (m: string, mode: Mode, id: string, body: { text: string }) => api.post<OrderDetail>(`/merchants/${m}/orders/${id}/notes?mode=${mode}`, body),

  // Customers
  customers: (m: string, mode: Mode, q: ListQuery & { search?: string } = {}) => api.get<Page<Customer>>(`/merchants/${m}/customers${qs({ mode, ...q })}`),
  customer: (m: string, mode: Mode, id: string) => api.get<Customer & { mandates: Mandate[] }>(`/merchants/${m}/customers/${id}${qs({ mode })}`),
  createCustomer: (m: string, mode: Mode, body: { email?: string; name?: string; phone?: string; externalRef?: string }) =>
    api.post<Customer>(`/merchants/${m}/customers?mode=${mode}`, body),
  updateCustomer: (m: string, mode: Mode, id: string, body: { email?: string; name?: string; phone?: string; externalRef?: string }) =>
    api.patch<Customer>(`/merchants/${m}/customers/${id}?mode=${mode}`, body),
  revokeMandate: (m: string, mode: Mode, mandateId: string) => api.post<Mandate>(`/merchants/${m}/mandates/${mandateId}/revoke?mode=${mode}`, {}),

  // Checkout
  sessions: (m: string, mode: Mode, q: ListQuery & { status?: string } = {}) =>
    api.get<Page<CheckoutSession>>(`/merchants/${m}/checkout/sessions${qs({ mode, ...q })}`),
  createSession: (
    m: string,
    mode: Mode,
    body: {
      amount?: string;
      asset?: string;
      description?: string;
      orderReference?: string;
      customerEmail?: string;
      allowedMethods?: Method[];
      expiresInMinutes?: number;
      successUrl?: string;
      cancelUrl?: string;
    },
  ) => api.post<CheckoutSession>(`/merchants/${m}/checkout/sessions?mode=${mode}`, body),
  expireSession: (m: string, mode: Mode, id: string) => api.post<CheckoutSession>(`/merchants/${m}/checkout/sessions/${id}/expire?mode=${mode}`, {}),
  links: (m: string, mode: Mode, q: ListQuery = {}) => api.get<Page<PaymentLink>>(`/merchants/${m}/links${qs({ mode, ...q })}`),
  link: (m: string, mode: Mode, id: string) => api.get<PaymentLink>(`/merchants/${m}/links/${id}${qs({ mode })}`),
  createLink: (
    m: string,
    mode: Mode,
    body: {
      kind?: 'link' | 'static_qr';
      title?: string;
      description?: string;
      asset?: string;
      amount?: string;
      minAmount?: string;
      maxAmount?: string;
      allowedMethods?: Method[];
      maxUses?: number;
      expiresAt?: string;
      successUrl?: string;
    },
  ) => api.post<PaymentLink>(`/merchants/${m}/links?mode=${mode}`, body),
  updateLink: (m: string, mode: Mode, id: string, body: { active?: boolean; title?: string }) => api.patch<PaymentLink>(`/merchants/${m}/links/${id}?mode=${mode}`, body),
  buttons: (m: string, mode: Mode, q: ListQuery = {}) => api.get<Page<PayButton>>(`/merchants/${m}/buttons${qs({ mode, ...q })}`),
  createButton: (
    m: string,
    mode: Mode,
    body: {
      name?: string;
      label?: ButtonLabel;
      description?: string;
      asset?: string;
      amount?: string;
      minAmount?: string;
      maxAmount?: string;
      allowedMethods?: Method[];
      allowedOrigins?: string[];
      style?: Record<string, string>;
      successUrl?: string;
    },
  ) => api.post<PayButton>(`/merchants/${m}/buttons?mode=${mode}`, body),
  updateButton: (m: string, mode: Mode, id: string, body: { active?: boolean; allowedOrigins?: string[]; name?: string }) =>
    api.patch<PayButton>(`/merchants/${m}/buttons/${id}?mode=${mode}`, body),
  posSession: (m: string, mode: Mode, body: { amount: string; asset?: string; description?: string; reference?: string }) =>
    api.post<CheckoutSession>(`/merchants/${m}/pos/sessions?mode=${mode}`, body),
  posStatus: (m: string, mode: Mode, id: string) => api.get<CheckoutSession>(`/merchants/${m}/pos/sessions/${id}${qs({ mode })}`),
  posCancel: (m: string, mode: Mode, id: string) => api.post<CheckoutSession>(`/merchants/${m}/pos/sessions/${id}/cancel?mode=${mode}`, {}),
  settings: (m: string) => api.get<CheckoutSettings>(`/merchants/${m}/checkout-settings`),
  putSettings: (
    m: string,
    body: {
      logoUrl?: string | null;
      accentColor?: string | null;
      defaultMethods?: Method[];
      sessionTtlMinutes?: number;
      collectEmail?: boolean;
      customMessage?: string | null;
      termsUrl?: string | null;
    },
  ) => api.put<CheckoutSettings>(`/merchants/${m}/checkout-settings`, body),

  // Developers
  apiKeys: (m: string) => api.get<Page<ApiKey>>(`/merchants/${m}/api-keys`),
  apiKeyRules: (m: string) => api.get<ApiKeyRules>(`/merchants/${m}/api-keys/permissions`),
  createApiKey: (m: string, body: { name: string; mode: Mode; permissions: ApiPermission[]; ipAllowlist?: string[] }) =>
    api.post<ApiKeyWithSecret>(`/merchants/${m}/api-keys`, body),
  updateApiKey: (m: string, keyId: string, body: { name?: string; permissions?: ApiPermission[]; ipAllowlist?: string[] }) =>
    api.patch<ApiKey>(`/merchants/${m}/api-keys/${keyId}`, body),
  rotateApiKey: (m: string, keyId: string, body: { graceHours?: number; compromised?: boolean }) =>
    api.post<ApiKeyWithSecret>(`/merchants/${m}/api-keys/${keyId}/rotate`, body),
  revokeApiKey: (m: string, keyId: string) => api.del<void>(`/merchants/${m}/api-keys/${keyId}`),
  eventTypes: (m: string) =>
    api.get<Page<EventType> & { policy: { maxAttempts: number; retryDelaysSeconds: number[]; signatureToleranceSeconds: number; sandboxDaySeconds: number } }>(
      `/merchants/${m}/webhook-event-types`,
    ),
  webhooks: (m: string, mode: Mode) => api.get<Page<WebhookEndpoint>>(`/merchants/${m}/webhooks${qs({ mode })}`),
  webhook: (m: string, id: string) => api.get<WebhookEndpoint>(`/merchants/${m}/webhooks/${id}`),
  createWebhook: (m: string, body: { url: string; events: string[]; mode: Mode; description?: string }) =>
    api.post<WebhookEndpoint & { secret: string }>(`/merchants/${m}/webhooks`, body),
  updateWebhook: (m: string, id: string, body: { url?: string; events?: string[]; description?: string | null; enabled?: boolean }) =>
    api.patch<WebhookEndpoint>(`/merchants/${m}/webhooks/${id}`, body),
  deleteWebhook: (m: string, id: string) => api.del<void>(`/merchants/${m}/webhooks/${id}`),
  revealWebhookSecret: (m: string, id: string) => api.post<{ secret: string; previousSecretExpiresAt: string | null }>(`/merchants/${m}/webhooks/${id}/secret`, {}),
  rotateWebhookSecret: (m: string, id: string, body: { graceHours?: number }) =>
    api.post<WebhookEndpoint & { secret: string }>(`/merchants/${m}/webhooks/${id}/rotate-secret`, body),
  testWebhook: (m: string, id: string) => api.post<WebhookDeliveryDetail>(`/merchants/${m}/webhooks/${id}/test`, {}),
  redriveWebhook: (m: string, id: string, body: { since?: string }) => api.post<{ queued: number }>(`/merchants/${m}/webhooks/${id}/redrive`, body),
  deliveries: (m: string, endpointId: string, q: ListQuery & { status?: string; eventType?: string } = {}) =>
    api.get<Page<WebhookDelivery>>(`/merchants/${m}/webhooks/${endpointId}/deliveries${qs({ ...q })}`),
  delivery: (m: string, id: string) => api.get<WebhookDeliveryDetail>(`/merchants/${m}/webhook-deliveries/${id}`),
  resendDelivery: (m: string, id: string) => api.post<WebhookDelivery>(`/merchants/${m}/webhook-deliveries/${id}/resend`, {}),
  events: (m: string, mode: Mode, q: ListQuery & { type?: string; objectId?: string } = {}) =>
    api.get<Page<MerchantEvent>>(`/merchants/${m}/events${qs({ mode, ...q })}`),

  // Invoicing
  invoices: (m: string, mode: Mode, q: ListQuery & { status?: string; search?: string; customerId?: string } = {}) =>
    api.get<Page<Invoice>>(`/merchants/${m}/invoices${qs({ mode, ...q })}`),
  invoiceSummary: (m: string, mode: Mode) => api.get<{ data: InvoiceSummary[] }>(`/merchants/${m}/invoices-summary${qs({ mode })}`),
  invoice: (m: string, mode: Mode, id: string) => api.get<InvoiceDetail>(`/merchants/${m}/invoices/${id}${qs({ mode })}`),
  createInvoice: (
    m: string,
    mode: Mode,
    body: {
      customerId?: string;
      customer?: { email?: string; name?: string; tag?: string };
      templateId?: string;
      asset?: string;
      items?: Array<{ description: string; quantity?: string; unitAmount: string; taxRate?: string }>;
      dueDate?: string;
      dueInDays?: number;
      notes?: string;
      footer?: string;
      taxLabel?: string;
      merchantTaxId?: string;
      allowPartial?: boolean;
      autoReminders?: boolean;
      send?: boolean;
    },
  ) => api.post<InvoiceDetail>(`/merchants/${m}/invoices?mode=${mode}`, body),
  updateInvoice: (
    m: string,
    mode: Mode,
    id: string,
    body: {
      customerId?: string;
      customer?: { email?: string; name?: string; tag?: string };
      asset?: string;
      items?: Array<{ description: string; quantity?: string; unitAmount: string; taxRate?: string }>;
      dueDate?: string;
      dueInDays?: number;
      notes?: string | null;
      footer?: string | null;
      taxLabel?: string | null;
      merchantTaxId?: string | null;
      allowPartial?: boolean;
      autoReminders?: boolean;
    },
  ) => api.patch<InvoiceDetail>(`/merchants/${m}/invoices/${id}?mode=${mode}`, body),
  deleteInvoice: (m: string, mode: Mode, id: string) => api.del<void>(`/merchants/${m}/invoices/${id}?mode=${mode}`),
  sendInvoice: (m: string, mode: Mode, id: string) => api.post<InvoiceDetail>(`/merchants/${m}/invoices/${id}/send?mode=${mode}`, {}),
  remindInvoice: (m: string, mode: Mode, id: string) => api.post<InvoiceDetail>(`/merchants/${m}/invoices/${id}/remind?mode=${mode}`, {}),
  voidInvoice: (m: string, mode: Mode, id: string, body: { reason?: string }) => api.post<InvoiceDetail>(`/merchants/${m}/invoices/${id}/void?mode=${mode}`, body),
  recordInvoicePayment: (
    m: string,
    mode: Mode,
    id: string,
    body: { amount: string; method?: 'cash' | 'bank_transfer' | 'cheque' | 'other'; reference?: string; note?: string; paidAt?: string },
  ) => api.post<InvoiceDetail>(`/merchants/${m}/invoices/${id}/payments?mode=${mode}`, body),
  deleteInvoicePayment: (m: string, mode: Mode, id: string, paymentId: string) =>
    api.del<InvoiceDetail>(`/merchants/${m}/invoices/${id}/payments/${paymentId}?mode=${mode}`),
  invoicePdf: (m: string, mode: Mode, id: string) => fetchDocument(`/merchants/${m}/invoices/${id}/pdf${qs({ mode })}`),
  templates: (m: string) => api.get<Page<InvoiceTemplate>>(`/merchants/${m}/invoice-templates`),
  createTemplate: (
    m: string,
    body: {
      name?: string;
      asset?: string;
      items?: Array<{ description: string; quantity?: string; unitAmount: string; taxRate?: string }>;
      notes?: string | null;
      footer?: string | null;
      taxLabel?: string | null;
      merchantTaxId?: string | null;
      dueInDays?: number | null;
      allowPartial?: boolean;
      autoReminders?: boolean;
    },
  ) => api.post<InvoiceTemplate>(`/merchants/${m}/invoice-templates`, body),
  updateTemplate: (
    m: string,
    id: string,
    body: {
      name?: string;
      asset?: string;
      items?: Array<{ description: string; quantity?: string; unitAmount: string; taxRate?: string }>;
      notes?: string | null;
      footer?: string | null;
      taxLabel?: string | null;
      merchantTaxId?: string | null;
      dueInDays?: number | null;
      allowPartial?: boolean;
      autoReminders?: boolean;
    },
  ) => api.patch<InvoiceTemplate>(`/merchants/${m}/invoice-templates/${id}`, body),
  deleteTemplate: (m: string, id: string) => api.del<void>(`/merchants/${m}/invoice-templates/${id}`),

  // Subscriptions
  plans: (m: string, mode: Mode, q: ListQuery & { active?: boolean } = {}) => api.get<Page<Plan>>(`/merchants/${m}/plans${qs({ mode, ...q })}`),
  createPlan: (
    m: string,
    mode: Mode,
    body: {
      name?: string;
      description?: string | null;
      asset?: string;
      amount?: string;
      interval?: PlanInterval;
      intervalCount?: number;
      trialDays?: number;
      proration?: 'prorate' | 'none';
    },
  ) => api.post<Plan>(`/merchants/${m}/plans?mode=${mode}`, body),
  updatePlan: (
    m: string,
    mode: Mode,
    id: string,
    body: { name?: string; description?: string | null; amount?: string; interval?: PlanInterval; intervalCount?: number; trialDays?: number; proration?: 'prorate' | 'none'; active?: boolean },
  ) => api.patch<Plan>(`/merchants/${m}/plans/${id}?mode=${mode}`, body),
  subscriptions: (m: string, mode: Mode, q: ListQuery & { status?: string; planId?: string; search?: string; customerId?: string } = {}) =>
    api.get<Page<Subscription>>(`/merchants/${m}/subscriptions${qs({ mode, ...q })}`),
  subscription: (m: string, mode: Mode, id: string) => api.get<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}${qs({ mode })}`),
  subscriptionSummary: (m: string, mode: Mode) => api.get<SubscriptionSummary>(`/merchants/${m}/subscriptions-summary${qs({ mode })}`),
  dunning: (m: string, mode: Mode, q: ListQuery = {}) => api.get<Dunning>(`/merchants/${m}/subscriptions-dunning${qs({ mode, ...q })}`),
  dunningSettings: (m: string) => api.get<DunningSettings>(`/merchants/${m}/subscription-settings`),
  putDunningSettings: (m: string, body: { retryDays: number[] }) => api.put<DunningSettings>(`/merchants/${m}/subscription-settings`, body),
  createSubscription: (
    m: string,
    mode: Mode,
    body: { planId: string; customerId?: string; customer?: { email?: string; name?: string; tag?: string }; quantity?: number; trialDays?: number; mandateId?: string; description?: string },
  ) => api.post<SubscriptionDetail>(`/merchants/${m}/subscriptions?mode=${mode}`, body),
  changeSubscription: (m: string, mode: Mode, id: string, body: { planId?: string; quantity?: number; effective?: 'now' | 'period_end' }) =>
    api.post<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}/change?mode=${mode}`, body),
  dropPendingChange: (m: string, mode: Mode, id: string) => api.del<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}/pending-change?mode=${mode}`),
  cancelSubscription: (m: string, mode: Mode, id: string, body: { atPeriodEnd?: boolean; reason?: string }) =>
    api.post<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}/cancel?mode=${mode}`, body),
  resumeSubscription: (m: string, mode: Mode, id: string) => api.post<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}/resume?mode=${mode}`, {}),
  retrySubscription: (m: string, mode: Mode, id: string) => api.post<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}/retry?mode=${mode}`, {}),
  testAdvance: (m: string, id: string, body: { outcome?: 'succeed' | 'decline' }) =>
    api.post<SubscriptionDetail>(`/merchants/${m}/subscriptions/${id}/test-advance?mode=test`, body),

  // Settlement and the balance
  balance: (m: string, mode: Mode) => api.get<Balance>(`/merchants/${m}/balance${qs({ mode })}`),
  settlements: (m: string, mode: Mode, q: ListQuery & { status?: string; asset?: string } = {}) =>
    api.get<Page<Settlement>>(`/merchants/${m}/settlements${qs({ mode, ...q })}`),
  settlement: (m: string, mode: Mode, id: string) => api.get<SettlementDetail>(`/merchants/${m}/settlements/${id}${qs({ mode })}`),
  settlementCsv: (m: string, mode: Mode, id: string) => fetchDocument(`/merchants/${m}/settlements/${id}/export${qs({ mode })}`),
  testRun: (m: string, body: { asset?: string; includeReserve?: boolean }) => api.post<Page<Settlement>>(`/merchants/${m}/settlements/test-run?mode=test`, body),
  withdrawals: (m: string, q: ListQuery & { status?: string } = {}) => api.get<Page<Withdrawal>>(`/merchants/${m}/withdrawals${qs({ ...q })}`),
  withdraw: (m: string, body: { asset: string; amount: string }, key: string) =>
    api.post<Withdrawal>(`/merchants/${m}/withdrawals`, body, true, { 'idempotency-key': key }),
  statement: (m: string, mode: Mode, q: { from?: string; to?: string; asset?: string } = {}) => api.get<Statement>(`/merchants/${m}/statements${qs({ mode, ...q })}`),
  statementExport: (m: string, mode: Mode, format: 'csv' | 'pdf', q: { from?: string; to?: string; asset?: string } = {}) =>
    fetchDocument(`/merchants/${m}/statements/export${qs({ mode, format, ...q })}`),

  // Disputes
  disputes: (m: string, mode: Mode, q: ListQuery & { state?: string; active?: boolean } = {}) =>
    api.get<Page<Dispute>>(`/merchants/${m}/disputes${qs({ mode, ...q })}`),
  disputeSummary: (m: string, mode: Mode) => api.get<DisputeSummary>(`/merchants/${m}/disputes/summary${qs({ mode })}`),
  dispute: (m: string, mode: Mode, id: string) => api.get<DisputeDetail>(`/merchants/${m}/disputes/${id}${qs({ mode })}`),
  disputeMessage: (m: string, mode: Mode, id: string, body: { message: string }) =>
    api.post<DisputeDetail>(`/merchants/${m}/disputes/${id}/messages?mode=${mode}`, body),
  submitDispute: (m: string, mode: Mode, id: string) => api.post<DisputeDetail>(`/merchants/${m}/disputes/${id}/submit?mode=${mode}`, {}),
  acceptDispute: (m: string, mode: Mode, id: string) => api.post<DisputeDetail>(`/merchants/${m}/disputes/${id}/accept?mode=${mode}`, {}),
  disputeFile: (m: string, mode: Mode, id: string, itemId: string) => fetchDocument(`/merchants/${m}/disputes/${id}/files/${itemId}${qs({ mode })}`),
  testDispute: (m: string, body: { paymentId: string; reasonCode: string; reason: string; amount?: string }) =>
    api.post<DisputeDetail>(`/merchants/${m}/disputes/test?mode=test`, body),
  testDecide: (m: string, id: string, body: { outcome: 'won' | 'lost'; note?: string }) =>
    api.post<DisputeDetail>(`/merchants/${m}/disputes/${id}/test-decide?mode=test`, body),

  // The signed-in person, for the Security and Notifications screens
  sessionsMine: () => api.get<Page<AuthSession>>('/auth/sessions'),
  revokeSession: (id: string) => api.del<void>(`/auth/sessions/${id}`),
  stepUpMethod: () => api.get<{ method: 'totp' | 'password' }>('/auth/step-up'),
  notifications: () => api.get<Page<Notification>>('/notifications'),
  markRead: (id: string) => api.patch<void>(`/notifications/${id}/read`, {}),
  markAllRead: () => api.post<void>('/notifications/read-all', {}),

  // The public checkout, which the sandbox playground drives as a customer would
  testPay: (sessionId: string, body: { method: Method; outcome: 'succeed' | 'decline' | 'three_ds'; email?: string }) =>
    api.post<{ payment: { id: string; status: string } | null; session: { id: string; status: string }; nextAction: unknown }>(
      `/checkout/sessions/${sessionId}/test-pay`,
      body,
      false,
    ),
  testConfirm: (sessionId: string, body: { code?: string; decision?: 'approve' | 'deny' }) =>
    api.post<{ payment: { id: string; status: string } | null; session: { id: string; status: string }; nextAction: unknown }>(
      `/checkout/sessions/${sessionId}/test-confirm`,
      body,
      false,
    ),
};

/**
 * An evidence file is multipart, which `api` (JSON only) cannot send. Kept
 * beside the other calls so the route is still listed in one place.
 */
export async function uploadDisputeFile(m: string, mode: Mode, id: string, file: File, description: string, token: string | null): Promise<DisputeDetail> {
  const form = new FormData();
  form.append('file', file);
  if (description.trim()) form.append('description', description.trim());
  const res = await fetch(`/api/v1/merchants/${m}/disputes/${id}/files?mode=${mode}`, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    const env = data as { error?: { code?: string; message?: string } } | null;
    const { ApiError } = await import('./api');
    throw new ApiError(res.status, env?.error?.code ?? 'error', env?.error?.message ?? `Upload failed (${res.status})`);
  }
  return data as DisputeDetail;
}

/** Saves a downloaded document (a PDF, a CSV) under the given name. */
export async function saveDocument(res: Response, filename: string): Promise<void> {
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = `Download failed (${res.status})`;
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message;
    } catch {
      /* not JSON */
    }
    const { ApiError } = await import('./api');
    throw new ApiError(res.status, 'download_failed', message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
