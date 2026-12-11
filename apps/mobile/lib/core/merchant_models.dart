// GENERATED FILE — DO NOT EDIT.
//
// Produced by `node scripts/gen-dart-models.mjs` from the merchant service's
// own view interfaces. Regenerate after any change to those interfaces; do
// not hand-edit, or the mobile app will drift from the API the way the web
// client did in P3.9 — eleven separate field-name mismatches, none of which
// a type checker could see.
//
// Source of truth: services/merchant/src/**

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class BusinessBrand {
  const BusinessBrand({
    required this.name,
    this.logoUrl,
    required this.accentColor,
    this.supportEmail,
    this.website,
    this.customMessage,
    this.termsUrl,
    required this.verified,
  });

  final String name;
  final String? logoUrl;
  final String accentColor;
  final String? supportEmail;
  final String? website;
  final String? customMessage;
  final String? termsUrl;
  /// True once the business passed verification (live payments).
  final bool verified;

  factory BusinessBrand.fromJson(Map<String, dynamic> j) => BusinessBrand(
        name: j['name'] as String,
        logoUrl: j['logoUrl'] == null ? null : j['logoUrl'] as String,
        accentColor: j['accentColor'] as String,
        supportEmail: j['supportEmail'] == null ? null : j['supportEmail'] as String,
        website: j['website'] == null ? null : j['website'] as String,
        customMessage: j['customMessage'] == null ? null : j['customMessage'] as String,
        termsUrl: j['termsUrl'] == null ? null : j['termsUrl'] as String,
        verified: j['verified'] as bool,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class BusinessRef {
  const BusinessRef({
    required this.id,
    required this.name,
  });

  final String id;
  final String name;

  factory BusinessRef.fromJson(Map<String, dynamic> j) => BusinessRef(
        id: j['id'] as String,
        name: j['name'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PaymentFailure {
  const PaymentFailure({
    required this.code,
    this.message,
  });

  final String code;
  final String? message;

  factory PaymentFailure.fromJson(Map<String, dynamic> j) => PaymentFailure(
        code: j['code'] as String,
        message: j['message'] == null ? null : j['message'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CheckoutLineItem {
  const CheckoutLineItem({
    required this.name,
    required this.quantity,
    required this.unitAmount,
    required this.amount,
  });

  final String name;
  final int quantity;
  final String unitAmount;
  final String amount;

  factory CheckoutLineItem.fromJson(Map<String, dynamic> j) => CheckoutLineItem(
        name: j['name'] as String,
        quantity: (j['quantity'] as num).toInt(),
        unitAmount: j['unitAmount'] as String,
        amount: j['amount'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AttemptCard {
  const AttemptCard({
    required this.last4,
    this.scheme,
  });

  final String last4;
  final String? scheme;

  factory AttemptCard.fromJson(Map<String, dynamic> j) => AttemptCard(
        last4: j['last4'] as String,
        scheme: j['scheme'] == null ? null : j['scheme'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CheckoutAttempt {
  const CheckoutAttempt({
    required this.id,
    required this.status,
    required this.method,
    this.card,
    this.failure,
    required this.createdAt,
  });

  final String id;
  final String status;
  final String method;
  final AttemptCard? card;
  final PaymentFailure? failure;
  final String createdAt;

  factory CheckoutAttempt.fromJson(Map<String, dynamic> j) => CheckoutAttempt(
        id: j['id'] as String,
        status: j['status'] as String,
        method: j['method'] as String,
        card: j['card'] == null ? null : AttemptCard.fromJson(j['card'] as Map<String, dynamic>),
        failure: j['failure'] == null ? null : PaymentFailure.fromJson(j['failure'] as Map<String, dynamic>),
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CheckoutNextAction {
  const CheckoutNextAction({
    required this.type,
    required this.challengeId,
    this.expiresAt,
    this.authorizationId,
    this.demoCode,
    this.test,
  });

  final String type;
  final String challengeId;
  final String? expiresAt;
  /// The card network's authorization, so the card service can send a fresh code. Live only.
  final String? authorizationId;
  /// Sandbox only — there is no phone to send the code to.
  final String? demoCode;
  final bool? test;

  factory CheckoutNextAction.fromJson(Map<String, dynamic> j) => CheckoutNextAction(
        type: j['type'] as String,
        challengeId: j['challengeId'] as String,
        expiresAt: j['expiresAt'] == null ? null : j['expiresAt'] as String,
        authorizationId: j['authorizationId'] == null ? null : j['authorizationId'] as String,
        demoCode: j['demoCode'] == null ? null : j['demoCode'] as String,
        test: j['test'] == null ? null : j['test'] as bool,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CheckoutSession {
  const CheckoutSession({
    required this.id,
    required this.mode,
    required this.status,
    required this.source,
    required this.asset,
    required this.amount,
    this.description,
    required this.lineItems,
    this.orderReference,
    required this.allowedMethods,
    required this.savePaymentMethod,
    required this.collectEmail,
    this.successUrl,
    this.cancelUrl,
    required this.expiresAt,
    this.completedAt,
    this.lastError,
    required this.merchant,
    this.attempt,
    this.nextAction,
    this.testOutcomes,
  });

  final String id;
  final String mode;
  final String status;
  final String source;
  final String asset;
  final String amount;
  final String? description;
  final List<CheckoutLineItem> lineItems;
  final String? orderReference;
  final List<String> allowedMethods;
  final bool savePaymentMethod;
  final bool collectEmail;
  final String? successUrl;
  final String? cancelUrl;
  final String expiresAt;
  final String? completedAt;
  final PaymentFailure? lastError;
  final BusinessBrand merchant;
  final CheckoutAttempt? attempt;
  final CheckoutNextAction? nextAction;
  final List<String>? testOutcomes;

  factory CheckoutSession.fromJson(Map<String, dynamic> j) => CheckoutSession(
        id: j['id'] as String,
        mode: j['mode'] as String,
        status: j['status'] as String,
        source: j['source'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        description: j['description'] == null ? null : j['description'] as String,
        lineItems: (j['lineItems'] as List<dynamic>).map((e) => CheckoutLineItem.fromJson(e as Map<String, dynamic>)).toList(),
        orderReference: j['orderReference'] == null ? null : j['orderReference'] as String,
        allowedMethods: (j['allowedMethods'] as List<dynamic>).map((e) => e as String).toList(),
        savePaymentMethod: j['savePaymentMethod'] as bool,
        collectEmail: j['collectEmail'] as bool,
        successUrl: j['successUrl'] == null ? null : j['successUrl'] as String,
        cancelUrl: j['cancelUrl'] == null ? null : j['cancelUrl'] as String,
        expiresAt: j['expiresAt'] as String,
        completedAt: j['completedAt'] == null ? null : j['completedAt'] as String,
        lastError: j['lastError'] == null ? null : PaymentFailure.fromJson(j['lastError'] as Map<String, dynamic>),
        merchant: BusinessBrand.fromJson(j['merchant'] as Map<String, dynamic>),
        attempt: j['attempt'] == null ? null : CheckoutAttempt.fromJson(j['attempt'] as Map<String, dynamic>),
        nextAction: j['nextAction'] == null ? null : CheckoutNextAction.fromJson(j['nextAction'] as Map<String, dynamic>),
        testOutcomes: j['testOutcomes'] == null ? null : (j['testOutcomes'] as List<dynamic>).map((e) => e as String).toList(),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CheckoutSessionRef {
  const CheckoutSessionRef({
    required this.id,
    required this.status,
    this.successUrl,
  });

  final String id;
  final String status;
  final String? successUrl;

  factory CheckoutSessionRef.fromJson(Map<String, dynamic> j) => CheckoutSessionRef(
        id: j['id'] as String,
        status: j['status'] as String,
        successUrl: j['successUrl'] == null ? null : j['successUrl'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CheckoutPayResult {
  const CheckoutPayResult({
    required this.payment,
    required this.session,
    this.nextAction,
  });

  final CheckoutAttempt payment;
  final CheckoutSessionRef session;
  final CheckoutNextAction? nextAction;

  factory CheckoutPayResult.fromJson(Map<String, dynamic> j) => CheckoutPayResult(
        payment: CheckoutAttempt.fromJson(j['payment'] as Map<String, dynamic>),
        session: CheckoutSessionRef.fromJson(j['session'] as Map<String, dynamic>),
        nextAction: j['nextAction'] == null ? null : CheckoutNextAction.fromJson(j['nextAction'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class OpenedCheckout {
  const OpenedCheckout({
    required this.id,
    required this.url,
  });

  final String id;
  final String url;

  factory OpenedCheckout.fromJson(Map<String, dynamic> j) => OpenedCheckout(
        id: j['id'] as String,
        url: j['url'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class OpenedCheckoutFor {
  const OpenedCheckoutFor({
    required this.id,
    required this.url,
    this.amount,
    required this.asset,
  });

  final String id;
  final String url;
  final String? amount;
  final String asset;

  factory OpenedCheckoutFor.fromJson(Map<String, dynamic> j) => OpenedCheckoutFor(
        id: j['id'] as String,
        url: j['url'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        asset: j['asset'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class BusinessLink {
  const BusinessLink({
    required this.slug,
    required this.kind,
    required this.mode,
    required this.title,
    this.description,
    required this.asset,
    this.amount,
    this.minAmount,
    this.maxAmount,
    required this.available,
    this.unavailableReason,
    required this.merchant,
  });

  final String slug;
  final String kind;
  final String mode;
  final String title;
  final String? description;
  final String asset;
  /// A fixed price, or null when the customer chooses inside the range.
  final String? amount;
  final String? minAmount;
  final String? maxAmount;
  final bool available;
  final String? unavailableReason;
  final BusinessBrand merchant;

  factory BusinessLink.fromJson(Map<String, dynamic> j) => BusinessLink(
        slug: j['slug'] as String,
        kind: j['kind'] as String,
        mode: j['mode'] as String,
        title: j['title'] as String,
        description: j['description'] == null ? null : j['description'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        minAmount: j['minAmount'] == null ? null : j['minAmount'] as String,
        maxAmount: j['maxAmount'] == null ? null : j['maxAmount'] as String,
        available: j['available'] as bool,
        unavailableReason: j['unavailableReason'] == null ? null : j['unavailableReason'] as String,
        merchant: BusinessBrand.fromJson(j['merchant'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class InvoiceLine {
  const InvoiceLine({
    required this.id,
    required this.description,
    required this.quantity,
    required this.unitAmount,
    required this.taxRate,
    required this.subtotal,
    required this.tax,
    required this.total,
  });

  final String id;
  final String description;
  final String quantity;
  final String unitAmount;
  final String taxRate;
  final String subtotal;
  final String tax;
  final String total;

  factory InvoiceLine.fromJson(Map<String, dynamic> j) => InvoiceLine(
        id: j['id'] as String,
        description: j['description'] as String,
        quantity: j['quantity'] as String,
        unitAmount: j['unitAmount'] as String,
        taxRate: j['taxRate'] as String,
        subtotal: j['subtotal'] as String,
        tax: j['tax'] as String,
        total: j['total'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class InvoiceBillTo {
  const InvoiceBillTo({
    this.name,
    this.email,
  });

  final String? name;
  final String? email;

  factory InvoiceBillTo.fromJson(Map<String, dynamic> j) => InvoiceBillTo(
        name: j['name'] == null ? null : j['name'] as String,
        email: j['email'] == null ? null : j['email'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class InvoicePayment {
  const InvoicePayment({
    this.amount,
    required this.method,
    required this.paidAt,
  });

  final String? amount;
  final String method;
  final String paidAt;

  factory InvoicePayment.fromJson(Map<String, dynamic> j) => InvoicePayment(
        amount: j['amount'] == null ? null : j['amount'] as String,
        method: j['method'] as String,
        paidAt: j['paidAt'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class BusinessInvoice {
  const BusinessInvoice({
    this.number,
    required this.mode,
    required this.status,
    required this.overdue,
    required this.merchant,
    required this.billTo,
    required this.asset,
    required this.items,
    required this.subtotal,
    required this.tax,
    required this.taxLabel,
    this.merchantTaxId,
    required this.total,
    required this.amountPaid,
    required this.amountDue,
    this.notes,
    this.footer,
    required this.dueAt,
    this.sentAt,
    this.paidAt,
    this.voidedAt,
    required this.payments,
    required this.payable,
    required this.allowPartial,
    this.minimumPayment,
    required this.pdfUrl,
  });

  /// Given when the invoice is sent, so every invoice a customer can open has one.
  final String? number;
  final String mode;
  final String status;
  final bool overdue;
  final BusinessBrand merchant;
  final InvoiceBillTo billTo;
  final String asset;
  final List<InvoiceLine> items;
  final String subtotal;
  final String tax;
  final String taxLabel;
  final String? merchantTaxId;
  final String total;
  final String amountPaid;
  final String amountDue;
  final String? notes;
  final String? footer;
  final String dueAt;
  final String? sentAt;
  final String? paidAt;
  final String? voidedAt;
  final List<InvoicePayment> payments;
  final bool payable;
  final bool allowPartial;
  final String? minimumPayment;
  final String pdfUrl;

  factory BusinessInvoice.fromJson(Map<String, dynamic> j) => BusinessInvoice(
        number: j['number'] == null ? null : j['number'] as String,
        mode: j['mode'] as String,
        status: j['status'] as String,
        overdue: j['overdue'] as bool,
        merchant: BusinessBrand.fromJson(j['merchant'] as Map<String, dynamic>),
        billTo: InvoiceBillTo.fromJson(j['billTo'] as Map<String, dynamic>),
        asset: j['asset'] as String,
        items: (j['items'] as List<dynamic>).map((e) => InvoiceLine.fromJson(e as Map<String, dynamic>)).toList(),
        subtotal: j['subtotal'] as String,
        tax: j['tax'] as String,
        taxLabel: j['taxLabel'] as String,
        merchantTaxId: j['merchantTaxId'] == null ? null : j['merchantTaxId'] as String,
        total: j['total'] as String,
        amountPaid: j['amountPaid'] as String,
        amountDue: j['amountDue'] as String,
        notes: j['notes'] == null ? null : j['notes'] as String,
        footer: j['footer'] == null ? null : j['footer'] as String,
        dueAt: j['dueAt'] as String,
        sentAt: j['sentAt'] == null ? null : j['sentAt'] as String,
        paidAt: j['paidAt'] == null ? null : j['paidAt'] as String,
        voidedAt: j['voidedAt'] == null ? null : j['voidedAt'] as String,
        payments: (j['payments'] as List<dynamic>).map((e) => InvoicePayment.fromJson(e as Map<String, dynamic>)).toList(),
        payable: j['payable'] as bool,
        allowPartial: j['allowPartial'] as bool,
        minimumPayment: j['minimumPayment'] == null ? null : j['minimumPayment'] as String,
        pdfUrl: j['pdfUrl'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class UpcomingCharge {
  const UpcomingCharge({
    required this.at,
    required this.amount,
    required this.retry,
  });

  final String at;
  final String amount;
  /// True when it is a retry of a payment that failed.
  final bool retry;

  factory UpcomingCharge.fromJson(Map<String, dynamic> j) => UpcomingCharge(
        at: j['at'] as String,
        amount: j['amount'] as String,
        retry: j['retry'] as bool,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Dunning {
  const Dunning({
    required this.amountDue,
    required this.attempts,
    this.nextRetryAt,
    this.lastFailure,
  });

  final String amountDue;
  final int attempts;
  final String? nextRetryAt;
  final PaymentFailure? lastFailure;

  factory Dunning.fromJson(Map<String, dynamic> j) => Dunning(
        amountDue: j['amountDue'] as String,
        attempts: (j['attempts'] as num).toInt(),
        nextRetryAt: j['nextRetryAt'] == null ? null : j['nextRetryAt'] as String,
        lastFailure: j['lastFailure'] == null ? null : PaymentFailure.fromJson(j['lastFailure'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class OfferPlan {
  const OfferPlan({
    required this.name,
    this.description,
    required this.interval,
    required this.intervalCount,
    required this.amount,
  });

  final String name;
  final String? description;
  final String interval;
  final int intervalCount;
  final String amount;

  factory OfferPlan.fromJson(Map<String, dynamic> j) => OfferPlan(
        name: j['name'] as String,
        description: j['description'] == null ? null : j['description'] as String,
        interval: j['interval'] as String,
        intervalCount: (j['intervalCount'] as num).toInt(),
        amount: j['amount'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SubscriptionOffer {
  const SubscriptionOffer({
    required this.id,
    required this.mode,
    required this.status,
    required this.merchant,
    this.customerName,
    required this.plan,
    required this.quantity,
    required this.asset,
    required this.amount,
    required this.trialDays,
    this.trialEnd,
    this.currentPeriodStart,
    this.currentPeriodEnd,
    required this.cancelAtPeriodEnd,
    this.endedAt,
    this.endedReason,
    this.upcoming,
    this.dunning,
    this.action,
    required this.subscriberLinked,
    required this.allowedMethods,
    this.incompleteExpiresAt,
    required this.dayLengthSeconds,
  });

  final String id;
  final String mode;
  final String status;
  final BusinessBrand merchant;
  final String? customerName;
  final OfferPlan plan;
  final int quantity;
  final String asset;
  /// One period's price: the plan's times the quantity.
  final String amount;
  final int trialDays;
  final String? trialEnd;
  final String? currentPeriodStart;
  final String? currentPeriodEnd;
  final bool cancelAtPeriodEnd;
  final String? endedAt;
  final String? endedReason;
  final UpcomingCharge? upcoming;
  final Dunning? dunning;
  /// What the page should offer: start a trial, subscribe and pay, pay what is overdue — or nothing.
  final String? action;
  final bool subscriberLinked;
  final List<String> allowedMethods;
  final String? incompleteExpiresAt;
  final int dayLengthSeconds;

  factory SubscriptionOffer.fromJson(Map<String, dynamic> j) => SubscriptionOffer(
        id: j['id'] as String,
        mode: j['mode'] as String,
        status: j['status'] as String,
        merchant: BusinessBrand.fromJson(j['merchant'] as Map<String, dynamic>),
        customerName: j['customerName'] == null ? null : j['customerName'] as String,
        plan: OfferPlan.fromJson(j['plan'] as Map<String, dynamic>),
        quantity: (j['quantity'] as num).toInt(),
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        trialDays: (j['trialDays'] as num).toInt(),
        trialEnd: j['trialEnd'] == null ? null : j['trialEnd'] as String,
        currentPeriodStart: j['currentPeriodStart'] == null ? null : j['currentPeriodStart'] as String,
        currentPeriodEnd: j['currentPeriodEnd'] == null ? null : j['currentPeriodEnd'] as String,
        cancelAtPeriodEnd: j['cancelAtPeriodEnd'] as bool,
        endedAt: j['endedAt'] == null ? null : j['endedAt'] as String,
        endedReason: j['endedReason'] == null ? null : j['endedReason'] as String,
        upcoming: j['upcoming'] == null ? null : UpcomingCharge.fromJson(j['upcoming'] as Map<String, dynamic>),
        dunning: j['dunning'] == null ? null : Dunning.fromJson(j['dunning'] as Map<String, dynamic>),
        action: j['action'] == null ? null : j['action'] as String,
        subscriberLinked: j['subscriberLinked'] as bool,
        allowedMethods: (j['allowedMethods'] as List<dynamic>).map((e) => e as String).toList(),
        incompleteExpiresAt: j['incompleteExpiresAt'] == null ? null : j['incompleteExpiresAt'] as String,
        dayLengthSeconds: (j['dayLengthSeconds'] as num).toInt(),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class MyPlan {
  const MyPlan({
    required this.id,
    required this.name,
    required this.interval,
    required this.intervalCount,
    required this.amount,
  });

  final String id;
  final String name;
  final String interval;
  final int intervalCount;
  final String amount;

  factory MyPlan.fromJson(Map<String, dynamic> j) => MyPlan(
        id: j['id'] as String,
        name: j['name'] as String,
        interval: j['interval'] as String,
        intervalCount: (j['intervalCount'] as num).toInt(),
        amount: j['amount'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class MySubscription {
  const MySubscription({
    required this.id,
    required this.status,
    required this.plan,
    required this.quantity,
    required this.asset,
    required this.amount,
    this.trialEnd,
    this.currentPeriodStart,
    this.currentPeriodEnd,
    required this.cancelAtPeriodEnd,
    this.canceledAt,
    this.endedAt,
    this.endedReason,
    this.upcoming,
    this.dunning,
    required this.url,
    required this.createdAt,
    required this.merchant,
  });

  final String id;
  final String status;
  final MyPlan plan;
  final int quantity;
  final String asset;
  final String amount;
  final String? trialEnd;
  final String? currentPeriodStart;
  final String? currentPeriodEnd;
  final bool cancelAtPeriodEnd;
  final String? canceledAt;
  final String? endedAt;
  final String? endedReason;
  final UpcomingCharge? upcoming;
  final Dunning? dunning;
  /// The hosted page that manages it — the web app's; the phone manages it in-app.
  final String url;
  final String createdAt;
  final BusinessRef merchant;

  factory MySubscription.fromJson(Map<String, dynamic> j) => MySubscription(
        id: j['id'] as String,
        status: j['status'] as String,
        plan: MyPlan.fromJson(j['plan'] as Map<String, dynamic>),
        quantity: (j['quantity'] as num).toInt(),
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        trialEnd: j['trialEnd'] == null ? null : j['trialEnd'] as String,
        currentPeriodStart: j['currentPeriodStart'] == null ? null : j['currentPeriodStart'] as String,
        currentPeriodEnd: j['currentPeriodEnd'] == null ? null : j['currentPeriodEnd'] as String,
        cancelAtPeriodEnd: j['cancelAtPeriodEnd'] as bool,
        canceledAt: j['canceledAt'] == null ? null : j['canceledAt'] as String,
        endedAt: j['endedAt'] == null ? null : j['endedAt'] as String,
        endedReason: j['endedReason'] == null ? null : j['endedReason'] as String,
        upcoming: j['upcoming'] == null ? null : UpcomingCharge.fromJson(j['upcoming'] as Map<String, dynamic>),
        dunning: j['dunning'] == null ? null : Dunning.fromJson(j['dunning'] as Map<String, dynamic>),
        url: j['url'] as String,
        createdAt: j['createdAt'] as String,
        merchant: BusinessRef.fromJson(j['merchant'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SavedCard {
  const SavedCard({
    this.last4,
    this.scheme,
    this.expMonth,
    this.expYear,
  });

  final String? last4;
  final String? scheme;
  final int? expMonth;
  final int? expYear;

  factory SavedCard.fromJson(Map<String, dynamic> j) => SavedCard(
        last4: j['last4'] == null ? null : j['last4'] as String,
        scheme: j['scheme'] == null ? null : j['scheme'] as String,
        expMonth: j['expMonth'] == null ? null : (j['expMonth'] as num).toInt(),
        expYear: j['expYear'] == null ? null : (j['expYear'] as num).toInt(),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SavedMethod {
  const SavedMethod({
    required this.id,
    required this.method,
    this.card,
    required this.status,
    required this.createdAt,
    this.revokedAt,
    this.revokedBy,
  });

  final String id;
  final String method;
  final SavedCard? card;
  final String status;
  final String createdAt;
  final String? revokedAt;
  /// Who stopped it: the customer, or the business.
  final String? revokedBy;

  factory SavedMethod.fromJson(Map<String, dynamic> j) => SavedMethod(
        id: j['id'] as String,
        method: j['method'] as String,
        card: j['card'] == null ? null : SavedCard.fromJson(j['card'] as Map<String, dynamic>),
        status: j['status'] as String,
        createdAt: j['createdAt'] as String,
        revokedAt: j['revokedAt'] == null ? null : j['revokedAt'] as String,
        revokedBy: j['revokedBy'] == null ? null : j['revokedBy'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class MySubscriptionDetail {
  const MySubscriptionDetail({
    required this.id,
    required this.status,
    required this.plan,
    required this.quantity,
    required this.asset,
    required this.amount,
    this.trialEnd,
    this.currentPeriodStart,
    this.currentPeriodEnd,
    required this.cancelAtPeriodEnd,
    this.canceledAt,
    this.endedAt,
    this.endedReason,
    this.upcoming,
    this.dunning,
    required this.url,
    required this.createdAt,
    required this.merchant,
    this.paymentMethod,
  });

  final String id;
  final String status;
  final MyPlan plan;
  final int quantity;
  final String asset;
  final String amount;
  final String? trialEnd;
  final String? currentPeriodStart;
  final String? currentPeriodEnd;
  final bool cancelAtPeriodEnd;
  final String? canceledAt;
  final String? endedAt;
  final String? endedReason;
  final UpcomingCharge? upcoming;
  final Dunning? dunning;
  /// The hosted page that manages it — the web app's; the phone manages it in-app.
  final String url;
  final String createdAt;
  final BusinessRef merchant;
  final SavedMethod? paymentMethod;

  factory MySubscriptionDetail.fromJson(Map<String, dynamic> j) => MySubscriptionDetail(
        id: j['id'] as String,
        status: j['status'] as String,
        plan: MyPlan.fromJson(j['plan'] as Map<String, dynamic>),
        quantity: (j['quantity'] as num).toInt(),
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        trialEnd: j['trialEnd'] == null ? null : j['trialEnd'] as String,
        currentPeriodStart: j['currentPeriodStart'] == null ? null : j['currentPeriodStart'] as String,
        currentPeriodEnd: j['currentPeriodEnd'] == null ? null : j['currentPeriodEnd'] as String,
        cancelAtPeriodEnd: j['cancelAtPeriodEnd'] as bool,
        canceledAt: j['canceledAt'] == null ? null : j['canceledAt'] as String,
        endedAt: j['endedAt'] == null ? null : j['endedAt'] as String,
        endedReason: j['endedReason'] == null ? null : j['endedReason'] as String,
        upcoming: j['upcoming'] == null ? null : UpcomingCharge.fromJson(j['upcoming'] as Map<String, dynamic>),
        dunning: j['dunning'] == null ? null : Dunning.fromJson(j['dunning'] as Map<String, dynamic>),
        url: j['url'] as String,
        createdAt: j['createdAt'] as String,
        merchant: BusinessRef.fromJson(j['merchant'] as Map<String, dynamic>),
        paymentMethod: j['paymentMethod'] == null ? null : SavedMethod.fromJson(j['paymentMethod'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SavedWithBusiness {
  const SavedWithBusiness({
    required this.id,
    required this.method,
    this.card,
    required this.status,
    required this.createdAt,
    this.revokedAt,
    this.revokedBy,
    required this.merchant,
  });

  final String id;
  final String method;
  final SavedCard? card;
  final String status;
  final String createdAt;
  final String? revokedAt;
  /// Who stopped it: the customer, or the business.
  final String? revokedBy;
  final BusinessRef merchant;

  factory SavedWithBusiness.fromJson(Map<String, dynamic> j) => SavedWithBusiness(
        id: j['id'] as String,
        method: j['method'] as String,
        card: j['card'] == null ? null : SavedCard.fromJson(j['card'] as Map<String, dynamic>),
        status: j['status'] as String,
        createdAt: j['createdAt'] as String,
        revokedAt: j['revokedAt'] == null ? null : j['revokedAt'] as String,
        revokedBy: j['revokedBy'] == null ? null : j['revokedBy'] as String,
        merchant: BusinessRef.fromJson(j['merchant'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PaymentDisputeRef {
  const PaymentDisputeRef({
    required this.id,
    required this.state,
  });

  final String id;
  final String state;

  factory PaymentDisputeRef.fromJson(Map<String, dynamic> j) => PaymentDisputeRef(
        id: j['id'] as String,
        state: j['state'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PaidCard {
  const PaidCard({
    required this.last4,
  });

  final String last4;

  factory PaidCard.fromJson(Map<String, dynamic> j) => PaidCard(
        last4: j['last4'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class BusinessPayment {
  const BusinessPayment({
    required this.id,
    required this.merchant,
    required this.method,
    required this.asset,
    this.amount,
    this.refunded,
    this.disputed,
    this.description,
    this.paidAt,
    this.card,
    this.dispute,
    this.disputable,
    this.disputeWindowEndsAt,
  });

  final String id;
  final BusinessRef merchant;
  final String method;
  final String asset;
  final String? amount;
  final String? refunded;
  final String? disputed;
  final String? description;
  final String? paidAt;
  final PaidCard? card;
  final PaymentDisputeRef? dispute;
  final String? disputable;
  final String? disputeWindowEndsAt;

  factory BusinessPayment.fromJson(Map<String, dynamic> j) => BusinessPayment(
        id: j['id'] as String,
        merchant: BusinessRef.fromJson(j['merchant'] as Map<String, dynamic>),
        method: j['method'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        refunded: j['refunded'] == null ? null : j['refunded'] as String,
        disputed: j['disputed'] == null ? null : j['disputed'] as String,
        description: j['description'] == null ? null : j['description'] as String,
        paidAt: j['paidAt'] == null ? null : j['paidAt'] as String,
        card: j['card'] == null ? null : PaidCard.fromJson(j['card'] as Map<String, dynamic>),
        dispute: j['dispute'] == null ? null : PaymentDisputeRef.fromJson(j['dispute'] as Map<String, dynamic>),
        disputable: j['disputable'] == null ? null : j['disputable'] as String,
        disputeWindowEndsAt: j['disputeWindowEndsAt'] == null ? null : j['disputeWindowEndsAt'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CustomerDispute {
  const CustomerDispute({
    required this.id,
    required this.mode,
    required this.paymentId,
    required this.source,
    required this.reasonCode,
    required this.reason,
    required this.state,
    required this.active,
    required this.method,
    required this.asset,
    required this.amount,
    required this.evidenceDueAt,
    this.submittedAt,
    this.outcome,
    this.decidedBy,
    this.decisionNote,
    required this.createdAt,
    this.resolvedAt,
    this.merchant,
    required this.repaid,
  });

  final String id;
  final String mode;
  final String paymentId;
  final String source;
  final String reasonCode;
  final String reason;
  final String state;
  final bool active;
  final String method;
  final String asset;
  final String amount;
  final String evidenceDueAt;
  final String? submittedAt;
  final String? outcome;
  final String? decidedBy;
  final String? decisionNote;
  final String createdAt;
  final String? resolvedAt;
  final BusinessRef? merchant;
  /// What came back to the customer: the whole amount once the business lost.
  final String repaid;

  factory CustomerDispute.fromJson(Map<String, dynamic> j) => CustomerDispute(
        id: j['id'] as String,
        mode: j['mode'] as String,
        paymentId: j['paymentId'] as String,
        source: j['source'] as String,
        reasonCode: j['reasonCode'] as String,
        reason: j['reason'] as String,
        state: j['state'] as String,
        active: j['active'] as bool,
        method: j['method'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        evidenceDueAt: j['evidenceDueAt'] as String,
        submittedAt: j['submittedAt'] == null ? null : j['submittedAt'] as String,
        outcome: j['outcome'] == null ? null : j['outcome'] as String,
        decidedBy: j['decidedBy'] == null ? null : j['decidedBy'] as String,
        decisionNote: j['decisionNote'] == null ? null : j['decisionNote'] as String,
        createdAt: j['createdAt'] as String,
        resolvedAt: j['resolvedAt'] == null ? null : j['resolvedAt'] as String,
        merchant: j['merchant'] == null ? null : BusinessRef.fromJson(j['merchant'] as Map<String, dynamic>),
        repaid: j['repaid'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class DisputeFile {
  const DisputeFile({
    this.name,
    this.contentType,
    this.size,
  });

  final String? name;
  final String? contentType;
  final int? size;

  factory DisputeFile.fromJson(Map<String, dynamic> j) => DisputeFile(
        name: j['name'] == null ? null : j['name'] as String,
        contentType: j['contentType'] == null ? null : j['contentType'] as String,
        size: j['size'] == null ? null : (j['size'] as num).toInt(),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class DisputeStateChange {
  const DisputeStateChange({
    this.from,
    this.to,
  });

  final String? from;
  final String? to;

  factory DisputeStateChange.fromJson(Map<String, dynamic> j) => DisputeStateChange(
        from: j['from'] == null ? null : j['from'] as String,
        to: j['to'] == null ? null : j['to'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class DisputeItem {
  const DisputeItem({
    required this.id,
    required this.party,
    required this.kind,
    this.body,
    this.file,
    this.state,
    required this.createdAt,
  });

  final String id;
  final String party;
  final String kind;
  final String? body;
  final DisputeFile? file;
  final DisputeStateChange? state;
  final String createdAt;

  factory DisputeItem.fromJson(Map<String, dynamic> j) => DisputeItem(
        id: j['id'] as String,
        party: j['party'] as String,
        kind: j['kind'] as String,
        body: j['body'] == null ? null : j['body'] as String,
        file: j['file'] == null ? null : DisputeFile.fromJson(j['file'] as Map<String, dynamic>),
        state: j['state'] == null ? null : DisputeStateChange.fromJson(j['state'] as Map<String, dynamic>),
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class DisputedPayment {
  const DisputedPayment({
    required this.id,
    this.amount,
    required this.method,
    this.description,
    this.paidAt,
    this.card,
  });

  final String id;
  final String? amount;
  final String method;
  final String? description;
  final String? paidAt;
  final AttemptCard? card;

  factory DisputedPayment.fromJson(Map<String, dynamic> j) => DisputedPayment(
        id: j['id'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        method: j['method'] as String,
        description: j['description'] == null ? null : j['description'] as String,
        paidAt: j['paidAt'] == null ? null : j['paidAt'] as String,
        card: j['card'] == null ? null : AttemptCard.fromJson(j['card'] as Map<String, dynamic>),
      );
}

/// Generated from the merchant service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CustomerDisputeDetail {
  const CustomerDisputeDetail({
    required this.id,
    required this.mode,
    required this.paymentId,
    required this.source,
    required this.reasonCode,
    required this.reason,
    required this.state,
    required this.active,
    required this.method,
    required this.asset,
    required this.amount,
    required this.evidenceDueAt,
    this.submittedAt,
    this.outcome,
    this.decidedBy,
    this.decisionNote,
    required this.createdAt,
    this.resolvedAt,
    this.merchant,
    required this.repaid,
    required this.payment,
    required this.thread,
    required this.actions,
  });

  final String id;
  final String mode;
  final String paymentId;
  final String source;
  final String reasonCode;
  final String reason;
  final String state;
  final bool active;
  final String method;
  final String asset;
  final String amount;
  final String evidenceDueAt;
  final String? submittedAt;
  final String? outcome;
  final String? decidedBy;
  final String? decisionNote;
  final String createdAt;
  final String? resolvedAt;
  final BusinessRef? merchant;
  /// What came back to the customer: the whole amount once the business lost.
  final String repaid;
  final DisputedPayment payment;
  final List<DisputeItem> thread;
  /// What the customer may do now — `respond`, `upload`, `withdraw`.
  final List<String> actions;

  factory CustomerDisputeDetail.fromJson(Map<String, dynamic> j) => CustomerDisputeDetail(
        id: j['id'] as String,
        mode: j['mode'] as String,
        paymentId: j['paymentId'] as String,
        source: j['source'] as String,
        reasonCode: j['reasonCode'] as String,
        reason: j['reason'] as String,
        state: j['state'] as String,
        active: j['active'] as bool,
        method: j['method'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        evidenceDueAt: j['evidenceDueAt'] as String,
        submittedAt: j['submittedAt'] == null ? null : j['submittedAt'] as String,
        outcome: j['outcome'] == null ? null : j['outcome'] as String,
        decidedBy: j['decidedBy'] == null ? null : j['decidedBy'] as String,
        decisionNote: j['decisionNote'] == null ? null : j['decisionNote'] as String,
        createdAt: j['createdAt'] as String,
        resolvedAt: j['resolvedAt'] == null ? null : j['resolvedAt'] as String,
        merchant: j['merchant'] == null ? null : BusinessRef.fromJson(j['merchant'] as Map<String, dynamic>),
        repaid: j['repaid'] as String,
        payment: DisputedPayment.fromJson(j['payment'] as Map<String, dynamic>),
        thread: (j['thread'] as List<dynamic>).map((e) => DisputeItem.fromJson(e as Map<String, dynamic>)).toList(),
        actions: (j['actions'] as List<dynamic>).map((e) => e as String).toList(),
      );
}

