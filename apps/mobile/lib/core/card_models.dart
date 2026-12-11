// GENERATED FILE — DO NOT EDIT.
//
// Produced by `node scripts/gen-dart-models.mjs` from the card-issuing service's
// own view interfaces. Regenerate after any change to those interfaces; do
// not hand-edit, or the mobile app will drift from the API the way the web
// client did in P3.9 — eleven separate field-name mismatches, none of which
// a type checker could see.
//
// Source of truth: services/card-issuing/src/**

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Card {
  const Card({
    required this.id,
    required this.type,
    required this.scheme,
    required this.status,
    required this.asset,
    required this.last4,
    required this.expMonth,
    required this.expYear,
    required this.artKey,
    this.label,
    this.merchantLock,
    this.merchantLockName,
    required this.singleUseConsumed,
    required this.hasPin,
    required this.networkToken,
    required this.createdAt,
  });

  final String id;
  final String type;
  final String scheme;
  final String status;
  final String asset;
  final String last4;
  final int expMonth;
  final int expYear;
  final String artKey;
  final String? label;
  final String? merchantLock;
  final String? merchantLockName;
  final bool singleUseConsumed;
  final bool hasPin;
  /// The network token. In a real system a cardholder never sees this — it is what the *merchant* holds instead of a PAN. It is returned here because in this sandbox the cardholder is also the merchant: the demo purchase, the 3DS screen and the acceptance walk all have to originate an authorization, and the only actor with a session is the person who owns the card. Safe to expose in a way a PAN is not, which is the entire argument for tokenization (ADR-012): the token authorizes nothing on its own — every authorization is still evaluated against the card's controls, limits and balance — and it can be rotated without reissuing the card. It disappears from this view the moment there is a merchant application to hold it, which is M06.
  final String networkToken;
  final String createdAt;

  factory Card.fromJson(Map<String, dynamic> j) => Card(
        id: j['id'] as String,
        type: j['type'] as String,
        scheme: j['scheme'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        last4: j['last4'] as String,
        expMonth: (j['expMonth'] as num).toInt(),
        expYear: (j['expYear'] as num).toInt(),
        artKey: j['artKey'] as String,
        label: j['label'] == null ? null : j['label'] as String,
        merchantLock: j['merchantLock'] == null ? null : j['merchantLock'] as String,
        merchantLockName: j['merchantLockName'] == null ? null : j['merchantLockName'] as String,
        singleUseConsumed: j['singleUseConsumed'] as bool,
        hasPin: j['hasPin'] as bool,
        networkToken: j['networkToken'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardControls {
  const CardControls({
    required this.online,
    required this.pos,
    required this.atm,
    required this.contactless,
    required this.international,
    required this.blockedMccs,
  });

  final bool online;
  final bool pos;
  final bool atm;
  final bool contactless;
  final bool international;
  final List<String> blockedMccs;

  factory CardControls.fromJson(Map<String, dynamic> j) => CardControls(
        online: j['online'] as bool,
        pos: j['pos'] as bool,
        atm: j['atm'] as bool,
        contactless: j['contactless'] as bool,
        international: j['international'] as bool,
        blockedMccs: (j['blockedMccs'] as List<dynamic>).map((e) => e as String).toList(),
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardLimit {
  const CardLimit({
    required this.window,
    this.mcc,
    required this.amount,
  });

  final String window;
  final String? mcc;
  /// Major units, decimal string.
  final String amount;

  factory CardLimit.fromJson(Map<String, dynamic> j) => CardLimit(
        window: j['window'] as String,
        mcc: j['mcc'] == null ? null : j['mcc'] as String,
        amount: j['amount'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardUsage {
  const CardUsage({
    required this.dailySpent,
    required this.monthlySpent,
  });

  final String dailySpent;
  final String monthlySpent;

  factory CardUsage.fromJson(Map<String, dynamic> j) => CardUsage(
        dailySpent: j['dailySpent'] as String,
        monthlySpent: j['monthlySpent'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardTransaction {
  const CardTransaction({
    required this.id,
    required this.merchantName,
    required this.merchantCountry,
    required this.mcc,
    required this.channel,
    required this.status,
    required this.amount,
    required this.captured,
    required this.refunded,
    required this.disputed,
    this.wallet,
    this.declineCode,
    this.declineReason,
    required this.createdAt,
  });

  final String id;
  final String merchantName;
  final String merchantCountry;
  final String mcc;
  final String channel;
  final String status;
  final String amount;
  final String captured;
  /// Returned to the cardholder against this purchase, by refund and by chargeback. Added in P5.11: a refunded purchase is still `captured` — see the note on `status` — so without these the list could not tell a purchase the cardholder got their money back on from one they did not.
  final String refunded;
  final String disputed;
  /// Paid through a phone wallet rather than the card itself. P5.11.
  final String? wallet;
  final String? declineCode;
  final String? declineReason;
  final String createdAt;

  factory CardTransaction.fromJson(Map<String, dynamic> j) => CardTransaction(
        id: j['id'] as String,
        merchantName: j['merchantName'] as String,
        merchantCountry: j['merchantCountry'] as String,
        mcc: j['mcc'] as String,
        channel: j['channel'] as String,
        status: j['status'] as String,
        amount: j['amount'] as String,
        captured: j['captured'] as String,
        refunded: j['refunded'] as String,
        disputed: j['disputed'] as String,
        wallet: j['wallet'] == null ? null : j['wallet'] as String,
        declineCode: j['declineCode'] == null ? null : j['declineCode'] as String,
        declineReason: j['declineReason'] == null ? null : j['declineReason'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PhysicalOrder {
  const PhysicalOrder({
    required this.id,
    required this.status,
    required this.trackingRef,
    required this.recipientName,
    required this.address,
    this.deliveredAt,
    required this.createdAt,
  });

  final String id;
  final String status;
  final String trackingRef;
  final String recipientName;
  final String address;
  final String? deliveredAt;
  final String createdAt;

  factory PhysicalOrder.fromJson(Map<String, dynamic> j) => PhysicalOrder(
        id: j['id'] as String,
        status: j['status'] as String,
        trackingRef: j['trackingRef'] as String,
        recipientName: j['recipientName'] as String,
        address: j['address'] as String,
        deliveredAt: j['deliveredAt'] == null ? null : j['deliveredAt'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardDetail {
  const CardDetail({
    required this.card,
    required this.controls,
    required this.limits,
    required this.usage,
    required this.transactions,
    this.physicalOrder,
    required this.walletTokens,
  });

  final Card card;
  final CardControls controls;
  final List<CardLimit> limits;
  final CardUsage usage;
  final List<CardTransaction> transactions;
  final PhysicalOrder? physicalOrder;
  /// The phones this card is in (P5.11). Removed tokens included, newest first.
  final List<WalletToken> walletTokens;

  factory CardDetail.fromJson(Map<String, dynamic> j) => CardDetail(
        card: Card.fromJson(j['card'] as Map<String, dynamic>),
        controls: CardControls.fromJson(j['controls'] as Map<String, dynamic>),
        limits: (j['limits'] as List<dynamic>).map((e) => CardLimit.fromJson(e as Map<String, dynamic>)).toList(),
        usage: CardUsage.fromJson(j['usage'] as Map<String, dynamic>),
        transactions: (j['transactions'] as List<dynamic>).map((e) => CardTransaction.fromJson(e as Map<String, dynamic>)).toList(),
        physicalOrder: j['physicalOrder'] == null ? null : PhysicalOrder.fromJson(j['physicalOrder'] as Map<String, dynamic>),
        walletTokens: (j['walletTokens'] as List<dynamic>).map((e) => WalletToken.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SimMerchant {
  const SimMerchant({
    required this.id,
    required this.name,
    required this.mcc,
    required this.country,
    required this.category,
    required this.alwaysDeclines,
    required this.alwaysChallenges,
  });

  final String id;
  final String name;
  final String mcc;
  final String country;
  final String category;
  final bool alwaysDeclines;
  final bool alwaysChallenges;

  factory SimMerchant.fromJson(Map<String, dynamic> j) => SimMerchant(
        id: j['id'] as String,
        name: j['name'] as String,
        mcc: j['mcc'] as String,
        country: j['country'] as String,
        category: j['category'] as String,
        alwaysDeclines: j['alwaysDeclines'] as bool,
        alwaysChallenges: j['alwaysChallenges'] as bool,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class WalletToken {
  const WalletToken({
    required this.id,
    required this.wallet,
    required this.walletName,
    required this.deviceName,
    required this.dpanLast4,
    required this.status,
    required this.createdAt,
  });

  final String id;
  final String wallet;
  final String walletName;
  final String deviceName;
  final String dpanLast4;
  final String status;
  final String createdAt;

  factory WalletToken.fromJson(Map<String, dynamic> j) => WalletToken(
        id: j['id'] as String,
        wallet: j['wallet'] as String,
        walletName: j['walletName'] as String,
        deviceName: j['deviceName'] as String,
        dpanLast4: j['dpanLast4'] as String,
        status: j['status'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardCapture {
  const CardCapture({
    required this.id,
    required this.amount,
    required this.refunded,
    required this.disputed,
    required this.returnable,
    required this.createdAt,
  });

  final String id;
  final String amount;
  final String refunded;
  final String disputed;
  /// What is left that a refund or chargeback may still return.
  final String returnable;
  final String createdAt;

  factory CardCapture.fromJson(Map<String, dynamic> j) => CardCapture(
        id: j['id'] as String,
        amount: j['amount'] as String,
        refunded: j['refunded'] as String,
        disputed: j['disputed'] as String,
        returnable: j['returnable'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardTimelineEntry {
  const CardTimelineEntry({
    required this.kind,
    required this.at,
    this.amount,
    this.detail,
  });

  final String kind;
  final String at;
  final String? amount;
  final String? detail;

  factory CardTimelineEntry.fromJson(Map<String, dynamic> j) => CardTimelineEntry(
        kind: j['kind'] as String,
        at: j['at'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        detail: j['detail'] == null ? null : j['detail'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CardTransactionDetail {
  const CardTransactionDetail({
    required this.cardId,
    required this.asset,
    required this.transaction,
    required this.captures,
    required this.timeline,
    this.challengeId,
  });

  final String cardId;
  final String asset;
  final CardTransaction transaction;
  final List<CardCapture> captures;
  final List<CardTimelineEntry> timeline;
  /// The live 3-D Secure challenge, while the purchase is waiting on one.
  final String? challengeId;

  factory CardTransactionDetail.fromJson(Map<String, dynamic> j) => CardTransactionDetail(
        cardId: j['cardId'] as String,
        asset: j['asset'] as String,
        transaction: CardTransaction.fromJson(j['transaction'] as Map<String, dynamic>),
        captures: (j['captures'] as List<dynamic>).map((e) => CardCapture.fromJson(e as Map<String, dynamic>)).toList(),
        timeline: (j['timeline'] as List<dynamic>).map((e) => CardTimelineEntry.fromJson(e as Map<String, dynamic>)).toList(),
        challengeId: j['challengeId'] == null ? null : j['challengeId'] as String,
      );
}

/// Generated from the card-issuing service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AuthorizationResult {
  const AuthorizationResult({
    required this.authorizationId,
    required this.status,
    required this.amount,
    required this.asset,
    required this.merchantName,
    this.holdEntryId,
    this.threeDs,
    this.challengeId,
    this.expiresAt,
    this.demoCode,
  });

  final String authorizationId;
  final String status;
  final String amount;
  final String asset;
  final String merchantName;
  /// The ledger entry holding the money. Approvals only.
  final String? holdEntryId;
  /// Whether this approval came through a challenge.
  final bool? threeDs;
  final String? challengeId;
  final String? expiresAt;
  /// The challenge code, returned because this is a simulator with no phone to send it to. Sandbox only; a real deployment sends it out of band and this field does not exist.
  final String? demoCode;

  factory AuthorizationResult.fromJson(Map<String, dynamic> j) => AuthorizationResult(
        authorizationId: j['authorizationId'] as String,
        status: j['status'] as String,
        amount: j['amount'] as String,
        asset: j['asset'] as String,
        merchantName: j['merchantName'] as String,
        holdEntryId: j['holdEntryId'] == null ? null : j['holdEntryId'] as String,
        threeDs: j['threeDs'] == null ? null : j['threeDs'] as bool,
        challengeId: j['challengeId'] == null ? null : j['challengeId'] as String,
        expiresAt: j['expiresAt'] == null ? null : j['expiresAt'] as String,
        demoCode: j['demoCode'] == null ? null : j['demoCode'] as String,
      );
}

