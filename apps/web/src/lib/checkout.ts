'use client';

import { api, ApiError, getAccessToken } from './api';
import type { MessageKey } from './i18n/en';

/**
 * The customer's side of a FinFusion checkout (M06) — the hosted page at
 * `/checkout/[id]`, merchant payment links at `/checkout/l/[slug]`, and the
 * methods a customer has let businesses keep.
 *
 * The page itself is public (whoever holds the link can see what they are being
 * asked to pay, and to whom); paying a live checkout needs the customer's own
 * sign-in, because FinFusion checkout is closed-loop — wallet or FinFusion card.
 */

export type CheckoutMethod = 'wallet' | 'card';
export type CheckoutStatus = 'open' | 'processing' | 'requires_action' | 'completed' | 'expired' | 'canceled';
export type TestOutcome = 'succeed' | 'decline' | 'three_ds';

export interface CheckoutBrand {
  name: string;
  logoUrl: string | null;
  accentColor: string;
  supportEmail: string | null;
  website: string | null;
  customMessage: string | null;
  termsUrl: string | null;
  /** True once the business passed verification (live payments). */
  verified: boolean;
}

export interface CheckoutLineItem {
  name: string;
  quantity: number;
  unitAmount: string;
  amount: string;
}

export interface CheckoutAttempt {
  id: string;
  status: 'processing' | 'requires_action' | 'succeeded' | 'failed' | 'canceled';
  method: CheckoutMethod;
  card: { last4: string; scheme: string | null } | null;
  failure: { code: string; message: string | null } | null;
  createdAt: string;
}

export interface NextAction {
  type: 'three_ds';
  challengeId: string;
  expiresAt?: string | null;
  /** Sandbox only — printed on the page so the demo can be walked without a phone. */
  demoCode?: string;
  test?: boolean;
  /** Live only: lets the page ask the card service for a fresh code. */
  authorizationId?: string | null;
}

export interface CheckoutView {
  id: string;
  mode: 'test' | 'live';
  status: CheckoutStatus;
  source: string;
  asset: string;
  amount: string;
  description: string | null;
  lineItems: CheckoutLineItem[];
  orderReference: string | null;
  allowedMethods: CheckoutMethod[];
  savePaymentMethod: boolean;
  collectEmail: boolean;
  successUrl: string | null;
  cancelUrl: string | null;
  expiresAt: string;
  completedAt: string | null;
  lastError: { code: string; message: string | null } | null;
  merchant: CheckoutBrand;
  attempt: CheckoutAttempt | null;
  nextAction: NextAction | null;
  testOutcomes: TestOutcome[] | null;
}

export interface AttemptResult {
  payment: CheckoutAttempt;
  session: { id: string; status: CheckoutStatus; successUrl: string | null };
  nextAction: NextAction | null;
}

export interface PublicLink {
  slug: string;
  kind: 'link' | 'static_qr';
  mode: 'test' | 'live';
  title: string;
  description: string | null;
  asset: string;
  amount: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  available: boolean;
  unavailableReason: string | null;
  merchant: CheckoutBrand;
}

export interface SavedWithBusiness {
  id: string;
  method: CheckoutMethod;
  card: { last4: string | null; scheme: string | null; expMonth: number | null; expYear: number | null } | null;
  status: 'active' | 'revoked';
  createdAt: string;
  revokedAt: string | null;
  revokedBy: 'customer' | 'merchant' | null;
  merchant: { id: string; name: string };
}

export const checkout = {
  view: (id: string) => api.get<CheckoutView>(`/checkout/sessions/${id}`, false),

  pay: (id: string, body: { method: CheckoutMethod; cardId?: string; savePaymentMethod?: boolean; presentment?: 'online' | 'tap' }) =>
    api.post<AttemptResult>(`/checkout/sessions/${id}/pay`, body),

  /** After answering 3-D Secure on the card's own route: capture and finish. */
  confirm: (id: string) => api.post<AttemptResult>(`/checkout/sessions/${id}/confirm`, {}),

  testPay: (id: string, body: { method: CheckoutMethod; outcome: TestOutcome; savePaymentMethod?: boolean; email?: string }) =>
    api.post<AttemptResult>(`/checkout/sessions/${id}/test-pay`, body, false),

  testConfirm: (id: string, body: { code?: string; decision?: 'approve' | 'deny' }) =>
    api.post<AttemptResult>(`/checkout/sessions/${id}/test-confirm`, body, false),

  link: (slug: string) => api.get<PublicLink>(`/checkout/links/${encodeURIComponent(slug)}`, false),

  openLink: (slug: string, body: { amount?: string; email?: string }) =>
    api.post<{ id: string; url: string }>(`/checkout/links/${encodeURIComponent(slug)}/sessions`, body, false),

  mandates: () => api.get<{ data: SavedWithBusiness[] }>('/checkout/mandates').then((r) => r.data),

  revokeMandate: (id: string) => api.post<SavedWithBusiness>(`/checkout/mandates/${id}/revoke`, {}),

  /** A hosted invoice — public; the token in the link is the credential. */
  invoice: (token: string) => api.get<PublicInvoice>(`/checkout/invoices/${encodeURIComponent(token)}`, false),

  /** Opens a checkout for the invoice: all of what is owed, or `amount` of it where parts are allowed. */
  payInvoice: (token: string, body: { amount?: string }) =>
    api.post<{ id: string; url: string; amount: string; asset: string }>(`/checkout/invoices/${encodeURIComponent(token)}/pay`, body, false),

  // --- Subscriptions (P6.6) -------------------------------------------------------

  /** A subscription offer — public; the token in the link is the credential. */
  subscription: (token: string) => api.get<PublicSubscription>(`/checkout/subscriptions/${encodeURIComponent(token)}`, false),

  /** Opens a checkout for the first period, or for what a past-due subscription owes. */
  subscriptionCheckout: (token: string) =>
    api.post<{ id: string; url: string; amount: string; asset: string }>(`/checkout/subscriptions/${encodeURIComponent(token)}/checkout`, {}, false),

  /** Starts a free trial with a method on file — signed in, under a step-up. */
  startTrial: (token: string, body: { method: CheckoutMethod; cardId?: string }) =>
    api.post<PublicSubscription>(`/checkout/subscriptions/${encodeURIComponent(token)}/start-trial`, body),

  /** Test mode: starts a trial with a chosen outcome, no sign-in. */
  testStartTrial: (token: string, body: { method: CheckoutMethod; outcome: 'succeed' | 'decline' }) =>
    api.post<PublicSubscription>(`/checkout/subscriptions/${encodeURIComponent(token)}/test-start-trial`, body, false),

  /** One of the signed-in user's subscriptions — a 404 when it is someone else's. */
  mySubscription: (id: string) => api.get<MySubscription>(`/checkout/my-subscriptions/${id}`),

  cancelMySubscription: (id: string, body: { reason?: string }) => api.post<MySubscription>(`/checkout/my-subscriptions/${id}/cancel`, body),

  resumeMySubscription: (id: string) => api.post<MySubscription>(`/checkout/my-subscriptions/${id}/resume`, {}),

  /** A new method for a running subscription (step-up); an overdue payment is retried on it. */
  updateSubscriptionMethod: (id: string, body: { method: CheckoutMethod; cardId?: string }) =>
    api.post<MySubscription>(`/checkout/my-subscriptions/${id}/payment-method`, body),

  /** Every live subscription the signed-in user pays, at any business, newest first. */
  mySubscriptions: () => api.get<{ data: MySubscriptionRow[] }>('/checkout/my-subscriptions').then((r) => r.data),

  // --- Disputes (P6.8 service, P6.11 screens) ----------------------------------------

  /** The user's live payments to FinFusion businesses, newest first, with what can still be disputed. */
  myPayments: (q: { limit?: number; cursor?: string } = {}) =>
    api.get<{ data: CustomerPayment[]; meta: { nextCursor: string | null } }>(`/checkout/my-payments${query(q)}`),

  /** One of those payments — the transaction detail screen asks before it offers "Dispute". */
  myPayment: (paymentId: string) => api.get<CustomerPayment>(`/checkout/my-payments/${paymentId}`),

  /** Dispute a payment: the business's money for it is held while it is decided. */
  openDispute: (paymentId: string, body: { reasonCode: DisputeReason; reason: string; amount?: string }) =>
    api.post<CustomerDisputeDetail>(`/checkout/my-payments/${paymentId}/disputes`, body),

  myDisputes: (q: { limit?: number; cursor?: string } = {}) =>
    api.get<{ data: CustomerDispute[]; meta: { nextCursor: string | null } }>(`/checkout/my-disputes${query(q)}`),

  myDispute: (id: string) => api.get<CustomerDisputeDetail>(`/checkout/my-disputes/${id}`),

  disputeMessage: (id: string, body: { message: string }) =>
    api.post<CustomerDisputeDetail>(`/checkout/my-disputes/${id}/messages`, body),

  /** The payment stands and the business's money is released. Only a dispute the customer opened. */
  withdrawDispute: (id: string) => api.post<CustomerDisputeDetail>(`/checkout/my-disputes/${id}/withdraw`, {}),
};

function query(q: { limit?: number; cursor?: string }): string {
  const p = new URLSearchParams();
  if (q.limit) p.set('limit', String(q.limit));
  if (q.cursor) p.set('cursor', q.cursor);
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Where a file in a dispute's thread is, for `fetchDocument` (which adds `/api/v1`). */
export function disputeFilePath(disputeId: string, itemId: string): string {
  return `/checkout/my-disputes/${disputeId}/files/${itemId}`;
}

/** The evidence types the service accepts, and its size limit — checked here first so the refusal is immediate. */
export const DISPUTE_FILE_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'text/plain'] as const;
export const DISPUTE_FILE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Adds a file to the customer's dispute. Multipart, which `api` (JSON only)
 * cannot send; the error carries the envelope's `details`, so a refusal such as
 * `too_large` is translated like any other.
 */
export async function uploadMyDisputeFile(id: string, file: File, description: string): Promise<CustomerDisputeDetail> {
  const form = new FormData();
  form.append('file', file);
  if (description.trim()) form.append('description', description.trim());
  const token = getAccessToken();
  const res = await fetch(`/api/v1/checkout/my-disputes/${id}/files`, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const data = parseJson(await res.text());
  if (!res.ok) {
    const env = data as { error?: { code?: string; message?: string; details?: Array<{ field?: string; issue: string }> } } | null;
    throw new ApiError(res.status, env?.error?.code ?? 'error', env?.error?.message ?? `Upload failed (${res.status})`, env?.error?.details);
  }
  return data as CustomerDisputeDetail;
}

/** A response body as JSON, or null when it is empty or not JSON (a proxy's HTML error page). */
function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

// --- Disputes: shapes ------------------------------------------------------------------

/** How long after paying a payment can be disputed — the service's `DISPUTE_WINDOW_DAYS`. */
export const DISPUTE_WINDOW_DAYS = 120;

/** The reasons a customer can give — the service's `CUSTOMER_REASONS`. */
export const DISPUTE_REASONS = ['not_received', 'not_as_described', 'duplicate', 'unrecognised', 'canceled', 'other'] as const;
export type DisputeReason = (typeof DISPUTE_REASONS)[number];

/** `won` and `lost` are from the business's side: `lost` means the customer is repaid. */
export type DisputeState = 'open' | 'evidence' | 'review' | 'won' | 'lost' | 'withdrawn';

export interface CustomerPayment {
  id: string;
  object: 'payment';
  merchant: { id: string; name: string };
  method: CheckoutMethod;
  asset: string;
  amount: string;
  refunded: string;
  disputed: string;
  description: string | null;
  paidAt: string | null;
  card: { last4: string } | null;
  /** The dispute still being decided, if any. */
  dispute: { id: string; state: DisputeState } | null;
  /** What can still be disputed: "0.00" once a dispute is open or the window has closed. */
  disputable: string;
  disputeWindowEndsAt: string | null;
}

export interface CustomerDispute {
  id: string;
  object: 'dispute';
  mode: 'test' | 'live';
  paymentId: string;
  /** `chargeback` when it came through the card network rather than this screen. */
  source: 'customer' | 'chargeback';
  reasonCode: string;
  reason: string;
  state: DisputeState;
  active: boolean;
  method: CheckoutMethod;
  asset: string;
  amount: string;
  /** When the business must have answered by. */
  evidenceDueAt: string;
  submittedAt: string | null;
  outcome: DisputeState | null;
  decidedBy: 'platform' | 'merchant' | 'customer' | 'deadline' | null;
  decisionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
  merchant?: { id: string; name: string };
  /** What came back to the customer: the whole amount once the business lost. */
  repaid: string;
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

export interface CustomerDisputeDetail extends CustomerDispute {
  payment: {
    id: string;
    amount: string;
    method: CheckoutMethod;
    description: string | null;
    orderReference: string | null;
    paidAt: string | null;
    card: { last4: string; scheme: string | null } | null;
  };
  thread: DisputeThreadItem[];
  /** What the customer may do now — the screen renders its controls from this. */
  actions: Array<'respond' | 'upload' | 'withdraw'>;
}

/** A row of `GET /checkout/my-subscriptions`. Managing one happens on its hosted page (`url`). */
export interface MySubscriptionRow {
  id: string;
  status: SubscriptionStatus;
  plan: { id: string; name: string; interval: PlanInterval; intervalCount: number; amount: string };
  quantity: number;
  asset: string;
  amount: string;
  trialEnd: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  endedAt: string | null;
  endedReason: 'customer' | 'merchant' | 'dunning' | 'incomplete_expired' | null;
  upcoming: SubscriptionUpcoming | null;
  dunning: SubscriptionDunning | null;
  url: string;
  createdAt: string;
  merchant: { id: string; name: string };
}

/** The same-origin path of a subscription's hosted page, from the absolute URL the service sends. */
export function subscriptionPath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname;
  } catch {
    return url.startsWith('/') ? url : `/${url}`;
  }
}

export type PlanInterval = 'day' | 'week' | 'month' | 'year';
export type SubscriptionStatus = 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled';

export interface SubscriptionUpcoming {
  at: string;
  amount: string;
  /** True when it is a retry of a payment that failed. */
  retry: boolean;
}

export interface SubscriptionDunning {
  amountDue: string;
  attempts: number;
  nextRetryAt: string | null;
  lastFailure: { code: string; message: string | null } | null;
}

export interface PublicSubscription {
  id: string;
  mode: 'test' | 'live';
  status: SubscriptionStatus;
  merchant: CheckoutBrand;
  customerName: string | null;
  plan: { name: string; description: string | null; interval: PlanInterval; intervalCount: number; amount: string };
  quantity: number;
  asset: string;
  /** One period's price: the plan's times the quantity. */
  amount: string;
  trialDays: number;
  trialEnd: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  endedAt: string | null;
  endedReason: 'customer' | 'merchant' | 'dunning' | 'incomplete_expired' | null;
  upcoming: SubscriptionUpcoming | null;
  dunning: SubscriptionDunning | null;
  action: 'start_trial' | 'subscribe' | 'pay' | null;
  subscriberLinked: boolean;
  allowedMethods: CheckoutMethod[];
  incompleteExpiresAt: string | null;
  dayLengthSeconds: number;
}

export interface MySubscription {
  id: string;
  status: SubscriptionStatus;
  cancelAtPeriodEnd: boolean;
  amount: string;
  asset: string;
  plan: { id: string; name: string; interval: PlanInterval; intervalCount: number; amount: string };
  currentPeriodEnd: string | null;
  upcoming: SubscriptionUpcoming | null;
  paymentMethod: { id: string; method: CheckoutMethod; card: { last4: string | null; scheme: string | null } | null } | null;
  merchant: { id: string; name: string };
}

/** Where the invoice's PDF is, on this origin (the web app proxies `/api/v1`). */
export function invoicePdfPath(token: string): string {
  return `/api/v1/checkout/invoices/${encodeURIComponent(token)}/pdf`;
}

export interface PublicInvoiceLine {
  id: string;
  description: string;
  quantity: string;
  unitAmount: string;
  taxRate: string;
  subtotal: string;
  tax: string;
  total: string;
}

export interface PublicInvoice {
  number: string;
  mode: 'test' | 'live';
  status: 'open' | 'partially_paid' | 'paid' | 'void';
  overdue: boolean;
  merchant: CheckoutBrand;
  billTo: { name: string | null; email: string | null };
  asset: string;
  items: PublicInvoiceLine[];
  subtotal: string;
  tax: string;
  taxLabel: string;
  merchantTaxId: string | null;
  total: string;
  amountPaid: string;
  amountDue: string;
  notes: string | null;
  footer: string | null;
  dueAt: string;
  sentAt: string | null;
  paidAt: string | null;
  voidedAt: string | null;
  payments: Array<{ amount: string; method: 'finfusion' | 'recorded'; paidAt: string }>;
  payable: boolean;
  allowPartial: boolean;
  minimumPayment: string;
  pdfUrl: string;
}

/**
 * Failure codes the checkout explains in the reader's own language.
 *
 * The merchant service answers with an English message and a stable code (the
 * `issue` in the error's details, and `failure.code` / `lastError.code` on the
 * session). A customer reading the page in Urdu was shown the English sentence,
 * so the codes a customer can actually meet at a checkout are translated here.
 * A code not in this list still shows the server's words: an English reason is
 * better than a vague translated one, and the list is the place to add it.
 */
export const CHECKOUT_FAILURE_KEYS: Readonly<Record<string, MessageKey>> = {
  insufficient_funds: 'checkout.fail.insufficientFunds',
  card_declined: 'checkout.fail.cardDeclined',
  cardholder_declined: 'checkout.fail.youDeclined',
  three_ds_failed: 'checkout.fail.threeDs',
  three_ds_expired: 'checkout.fail.threeDsExpired',
  wrong_code: 'checkout.fail.wrongCode',
  service_unavailable: 'checkout.fail.unavailable',
  card_network_unavailable: 'checkout.fail.unavailable',
  session_processing: 'checkout.fail.inProgress',
  method_not_allowed: 'checkout.fail.methodNotAllowed',
  // Paying an invoice (P6.5).
  more_than_due: 'checkout.fail.moreThanDue',
  partial_not_allowed: 'checkout.fail.partialNotAllowed',
  below_minimum: 'checkout.fail.belowMinimum',
  already_paid: 'checkout.fail.alreadyPaid',
  not_payable: 'checkout.fail.notPayable',
  // Starting or keeping a subscription (P6.6).
  nothing_due: 'checkout.fail.nothingDue',
  subscription_ended: 'checkout.fail.subscriptionEnded',
  not_startable: 'checkout.fail.notStartable',
  trial_needs_setup: 'checkout.fail.trialNeedsSetup',
  other_subscriber: 'checkout.fail.otherSubscriber',
  single_use_card: 'checkout.fail.singleUseCard',
  card_frozen: 'checkout.fail.cardFrozen',
  channel_blocked: 'checkout.fail.channelBlocked',
  mcc_blocked: 'checkout.fail.mccBlocked',
  card_expired: 'checkout.fail.cardExpired',
  wrong_currency: 'checkout.fail.wrongCurrency',
  // Disputing a payment, and the thread after (P6.11). Each is a `details[].issue`
  // the disputes service sends to a customer; `malformed` is not here because it
  // is shared by three fields, and the screens check those before sending.
  payment_not_succeeded: 'c.fail.paymentNotSucceeded',
  dispute_window_closed: 'c.fail.windowClosed',
  already_disputed: 'c.fail.alreadyDisputed',
  refund_in_flight: 'c.fail.refundInFlight',
  exceeds_disputable: 'c.fail.exceedsDisputable',
  resolved: 'c.fail.resolved',
  stale: 'c.fail.stale',
  chargeback: 'c.fail.chargeback',
  too_large: 'c.fail.fileTooLarge',
  unsupported_type: 'c.fail.fileType',
  too_many_files: 'c.fail.tooManyFiles',
};

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** A failure code and the server's message, in the reader's language when we know the code. */
export function failureText(t: Translate, code: string | null | undefined, message: string | null | undefined): string {
  const key = code ? CHECKOUT_FAILURE_KEYS[code] : undefined;
  if (key) return t(key);
  return message ?? t('error.generic');
}

/** What to show for an error thrown by a checkout call. */
export function checkoutErrorText(t: Translate, e: unknown): string {
  if (!(e instanceof ApiError)) return t('error.network');
  const known = e.details?.find((d) => d.issue in CHECKOUT_FAILURE_KEYS)?.issue;
  return failureText(t, known, e.message);
}

/** "every month", "every 3 months" — how often a plan bills, in the reader's language. A plan bills at most yearly. */
export function everyText(t: Translate, interval: PlanInterval, count: number): string {
  if (interval === 'year') return t('subscribe.every.year');
  if (count === 1) return t(`subscribe.every.${interval}`);
  return t(`subscribe.every.${interval}s`, { count });
}

/** Whether a decimal string is a payable amount with at most `scale` places. */
export function isAmount(raw: string, scale = 2): boolean {
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return false;
  if ((m[2]?.length ?? 0) > scale) return false;
  return Number(raw) > 0;
}
