import type { CheckoutPageService } from '../acquiring/checkout-page.service.js';
import type { AcquiringService } from '../acquiring/acquiring.service.js';
import type { LinksService } from '../acquiring/links.service.js';
import type { InvoicesService } from '../invoicing/invoices.service.js';
import type { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import type { DisputesService } from '../disputes/disputes.service.js';
import type { CustomersService } from '../acquiring/customers.service.js';

/**
 * What this service tells a **customer** — the person paying a business — as
 * named interfaces (P6.11).
 *
 * ## Why these exist
 *
 * The views a customer reads were object literals, typed by inference. That is
 * readable inside the service and invisible outside it: the web client
 * hand-wrote the shapes, and the mobile app — whose models are *generated* from
 * the services' interfaces (`scripts/gen-dart-models.mjs`) — had nothing to
 * generate from. P5.9 met the same wall in the card service and declared its
 * views; this is that, for the merchant suite.
 *
 * ## How they are kept true
 *
 * Each interface is checked against the function that produces the shape, by
 * the `Shows` assertions at the bottom: the real return type must be assignable
 * to the interface, so a field renamed, retyped or dropped in the service fails
 * `tsc` here rather than decoding to null on a phone. The interfaces may name
 * fewer fields than the service sends (a customer screen needs less than the
 * API returns); they may not name one it does not send.
 *
 * Literal unions are written out rather than taken from the schema's
 * `(typeof X)[number]` types, because the generator reads this file as text and
 * resolves only plain aliases; the assertions make sure the two agree.
 */

export type Mode = 'test' | 'live';
export type Method = 'wallet' | 'card';

// --- Shared pieces --------------------------------------------------------------------------

/** The business, as the hosted pages show it. */
export interface BusinessBrandView {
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

/** A business named in the customer's own lists. */
export interface BusinessRefView {
  id: string;
  name: string;
}

/** A refusal or a failure: a stable code to translate, and the service's words to fall back on. */
export interface FailureView {
  code: string;
  message: string | null;
}

// --- Paying a checkout ----------------------------------------------------------------------

export interface CheckoutLineItemView {
  name: string;
  quantity: number;
  unitAmount: string;
  amount: string;
}

export interface AttemptCardView {
  last4: string;
  scheme: string | null;
}

export interface CheckoutAttemptView {
  id: string;
  status: 'processing' | 'requires_action' | 'succeeded' | 'failed' | 'canceled';
  method: Method;
  card: AttemptCardView | null;
  failure: FailureView | null;
  createdAt: string;
}

/** What the customer must do next to finish a card payment: answer 3-D Secure. */
export interface CheckoutNextActionView {
  type: 'three_ds';
  challengeId: string;
  expiresAt?: string | null;
  /** The card network's authorization, so the card service can send a fresh code. Live only. */
  authorizationId?: string | null;
  /** Sandbox only — there is no phone to send the code to. */
  demoCode?: string;
  test?: boolean;
}

/** `GET /checkout/sessions/:id` — what the hosted checkout shows. */
export interface CheckoutSessionView {
  id: string;
  mode: Mode;
  status: 'open' | 'processing' | 'requires_action' | 'completed' | 'expired' | 'canceled';
  source: 'checkout' | 'api' | 'link' | 'button' | 'pos' | 'invoice' | 'subscription';
  asset: string;
  amount: string;
  description: string | null;
  lineItems: CheckoutLineItemView[];
  orderReference: string | null;
  allowedMethods: Method[];
  savePaymentMethod: boolean;
  collectEmail: boolean;
  successUrl: string | null;
  cancelUrl: string | null;
  expiresAt: string;
  completedAt: string | null;
  lastError: FailureView | null;
  merchant: BusinessBrandView;
  attempt: CheckoutAttemptView | null;
  nextAction: CheckoutNextActionView | null;
  testOutcomes: Array<'succeed' | 'decline' | 'three_ds'> | null;
}

export interface CheckoutSessionRefView {
  id: string;
  status: string;
  successUrl: string | null;
}

/** `POST /checkout/sessions/:id/pay` and `…/confirm`. */
export interface CheckoutPayResultView {
  payment: CheckoutAttemptView;
  session: CheckoutSessionRefView;
  nextAction: CheckoutNextActionView | null;
}

/** A checkout opened for the customer: from a link, an invoice, or a subscription. */
export interface OpenedCheckoutView {
  id: string;
  url: string;
}

/** A checkout opened for an invoice or a subscription, with what it is for. */
export interface OpenedCheckoutForView {
  id: string;
  url: string;
  amount: string | null;
  asset: string;
}

/** `GET /checkout/links/:slug` — a payment link or a counter QR. */
export interface BusinessLinkView {
  slug: string;
  kind: 'link' | 'static_qr';
  mode: Mode;
  title: string;
  description: string | null;
  asset: string;
  /** A fixed price, or null when the customer chooses inside the range. */
  amount: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  available: boolean;
  unavailableReason: string | null;
  merchant: BusinessBrandView;
}

// --- An invoice ------------------------------------------------------------------------------

export interface InvoiceLineView {
  id: string;
  description: string;
  quantity: string;
  unitAmount: string;
  taxRate: string;
  subtotal: string;
  tax: string;
  total: string;
}

export interface InvoiceBillToView {
  name: string | null;
  email: string | null;
}

export interface InvoicePaymentView {
  amount: string | null;
  method: 'finfusion' | 'recorded';
  paidAt: string;
}

/** `GET /checkout/invoices/:token` — the invoice behind the link. */
export interface BusinessInvoiceView {
  /** Given when the invoice is sent, so every invoice a customer can open has one. */
  number: string | null;
  mode: Mode;
  status: 'draft' | 'open' | 'partially_paid' | 'paid' | 'void';
  overdue: boolean;
  merchant: BusinessBrandView;
  billTo: InvoiceBillToView;
  asset: string;
  items: InvoiceLineView[];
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
  payments: InvoicePaymentView[];
  payable: boolean;
  allowPartial: boolean;
  minimumPayment: string | null;
  pdfUrl: string;
}

// --- Subscriptions ---------------------------------------------------------------------------

export type PlanInterval = 'day' | 'week' | 'month' | 'year';
export type SubscriptionStatus = 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled';

export interface UpcomingChargeView {
  at: string;
  amount: string;
  /** True when it is a retry of a payment that failed. */
  retry: boolean;
}

export interface DunningView {
  amountDue: string;
  attempts: number;
  nextRetryAt: string | null;
  lastFailure: FailureView | null;
}

export interface OfferPlanView {
  name: string;
  description: string | null;
  interval: PlanInterval;
  intervalCount: number;
  amount: string;
}

/** `GET /checkout/subscriptions/:token` — an offer and where it stands. */
export interface SubscriptionOfferView {
  id: string;
  mode: Mode;
  status: SubscriptionStatus;
  merchant: BusinessBrandView;
  customerName: string | null;
  plan: OfferPlanView;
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
  upcoming: UpcomingChargeView | null;
  dunning: DunningView | null;
  /** What the page should offer: start a trial, subscribe and pay, pay what is overdue — or nothing. */
  action: 'start_trial' | 'subscribe' | 'pay' | null;
  subscriberLinked: boolean;
  allowedMethods: Method[];
  incompleteExpiresAt: string | null;
  dayLengthSeconds: number;
}

export interface MyPlanView {
  id: string;
  name: string;
  interval: PlanInterval;
  intervalCount: number;
  amount: string;
}

/** A row of `GET /checkout/my-subscriptions`. */
export interface MySubscriptionView {
  id: string;
  status: SubscriptionStatus;
  plan: MyPlanView;
  quantity: number;
  asset: string;
  amount: string;
  trialEnd: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  endedAt: string | null;
  endedReason: 'customer' | 'merchant' | 'dunning' | 'incomplete_expired' | null;
  upcoming: UpcomingChargeView | null;
  dunning: DunningView | null;
  /** The hosted page that manages it — the web app's; the phone manages it in-app. */
  url: string;
  createdAt: string;
  merchant: BusinessRefView;
}

export interface SavedCardView {
  last4: string | null;
  scheme: string | null;
  expMonth: number | null;
  expYear: number | null;
}

/** A method the customer let a business keep — what pays a subscription. */
export interface SavedMethodView {
  id: string;
  method: Method;
  card: SavedCardView | null;
  status: 'active' | 'revoked';
  createdAt: string;
  revokedAt: string | null;
  /** Who stopped it: the customer, or the business. */
  revokedBy: string | null;
}

/** A row of `GET /checkout/mandates` — a business the customer let charge them without being there. */
export interface SavedWithBusinessView extends SavedMethodView {
  merchant: BusinessRefView;
}

/** `GET /checkout/my-subscriptions/:id`, and what cancel, resume and a new method answer. */
export interface MySubscriptionDetailView extends MySubscriptionView {
  paymentMethod: SavedMethodView | null;
}

// --- Disputes --------------------------------------------------------------------------------

/** From the business's side: `lost` means the customer is repaid. */
export type DisputeState = 'open' | 'evidence' | 'review' | 'won' | 'lost' | 'withdrawn';

export interface PaymentDisputeRefView {
  id: string;
  state: DisputeState;
}

export interface PaidCardView {
  last4: string;
}

/** `GET /checkout/my-payments[/:id]` — a payment to a business, and what of it can still be disputed. */
export interface CustomerPaymentView {
  id: string;
  merchant: BusinessRefView;
  method: Method;
  asset: string;
  amount: string | null;
  refunded: string | null;
  disputed: string | null;
  description: string | null;
  paidAt: string | null;
  card: PaidCardView | null;
  dispute: PaymentDisputeRefView | null;
  disputable: string | null;
  disputeWindowEndsAt: string | null;
}

/** A row of `GET /checkout/my-disputes`. */
export interface CustomerDisputeView {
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
  decidedBy: 'platform' | 'merchant' | 'customer' | 'deadline' | null;
  decisionNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
  merchant?: BusinessRefView;
  /** What came back to the customer: the whole amount once the business lost. */
  repaid: string;
}

export interface DisputeFileView {
  name: string | null;
  contentType: string | null;
  size: number | null;
}

export interface DisputeStateChangeView {
  from: DisputeState | null;
  to: DisputeState | null;
}

/** One entry in a dispute's thread: a message, a file, or a change of state. */
export interface DisputeItemView {
  id: string;
  party: 'merchant' | 'customer' | 'platform' | 'system';
  kind: 'state' | 'message' | 'file';
  body: string | null;
  file: DisputeFileView | null;
  state: DisputeStateChangeView | null;
  createdAt: string;
}

export interface DisputedPaymentView {
  id: string;
  amount: string | null;
  method: Method;
  description: string | null;
  paidAt: string | null;
  card: AttemptCardView | null;
}

/** `GET /checkout/my-disputes/:id`, and what a message, a file or a withdrawal answers. */
export interface CustomerDisputeDetailView extends CustomerDisputeView {
  payment: DisputedPaymentView;
  thread: DisputeItemView[];
  /** What the customer may do now — `respond`, `upload`, `withdraw`. */
  actions: string[];
}

// --- The assertions ----------------------------------------------------------------------------

/** Compiles only when `Actual` can be read as `Contract` — every field present, every type compatible. */
type Shows<Actual extends Contract, Contract> = [Actual, Contract];
type Out<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;
/** The customer's branch of a view that is drawn differently for each reader. */
type ForCustomer<T> = Extract<T, { repaid: string }>;

export type CustomerViewContracts = [
  Shows<Out<CheckoutPageService['view']>, CheckoutSessionView>,
  Shows<Out<AcquiringService['pay']>, CheckoutPayResultView>,
  Shows<Out<AcquiringService['confirm']>, CheckoutPayResultView>,
  Shows<Out<LinksService['publicLink']>, BusinessLinkView>,
  Shows<Out<LinksService['openLink']>, OpenedCheckoutView>,
  Shows<Out<InvoicesService['publicView']>, BusinessInvoiceView>,
  Shows<Out<InvoicesService['openPayment']>, OpenedCheckoutForView>,
  Shows<Out<SubscriptionsService['publicView']>, SubscriptionOfferView>,
  Shows<Out<SubscriptionsService['openCheckout']>, OpenedCheckoutForView>,
  Shows<Out<SubscriptionsService['startTrialFromPage']>, SubscriptionOfferView>,
  Shows<Out<SubscriptionsService['mine']>[number], MySubscriptionView>,
  Shows<Out<SubscriptionsService['mineOne']>, MySubscriptionDetailView>,
  Shows<Out<SubscriptionsService['cancelMine']>, MySubscriptionDetailView>,
  Shows<Out<SubscriptionsService['resumeMine']>, MySubscriptionDetailView>,
  Shows<Out<SubscriptionsService['updateMethodMine']>, MySubscriptionDetailView>,
  Shows<Out<DisputesService['myPayments']>['data'][number], CustomerPaymentView>,
  Shows<Out<DisputesService['myPayment']>, CustomerPaymentView>,
  Shows<ForCustomer<Out<DisputesService['mine']>['data'][number]>, CustomerDisputeView>,
  Shows<ForCustomer<Out<DisputesService['forCustomer']>>, CustomerDisputeDetailView>,
  Shows<ForCustomer<Out<DisputesService['openByCustomer']>>, CustomerDisputeDetailView>,
  Shows<Out<CustomersService['mine']>[number], SavedWithBusinessView>,
  Shows<Out<CustomersService['revokeMine']>, SavedMethodView>,
];
