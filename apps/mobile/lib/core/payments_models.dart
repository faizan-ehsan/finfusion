// GENERATED FILE — DO NOT EDIT.
//
// Produced by `node scripts/gen-dart-models.mjs` from the payments service's
// own view interfaces. Regenerate after any change to those interfaces; do
// not hand-edit, or the mobile app will drift from the API the way the web
// client did in P3.9 — eleven separate field-name mismatches, none of which
// a type checker could see.
//
// Source of truth: services/payments/src/**

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ActivityParty {
  const ActivityParty({
    required this.name,
    this.detail,
    required this.isSelf,
  });

  final String name;
  /// An @tag, an IBAN, or "unverified" for a guest — whatever qualifies the name.
  final String? detail;
  /// True when this side is the person asking.
  final bool isSelf;

  factory ActivityParty.fromJson(Map<String, dynamic> j) => ActivityParty(
        name: j['name'] as String,
        detail: j['detail'] == null ? null : j['detail'] as String,
        isSelf: j['isSelf'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ActivityItem {
  const ActivityItem({
    required this.id,
    required this.kind,
    required this.direction,
    required this.status,
    required this.asset,
    required this.amount,
    required this.fee,
    required this.total,
    required this.from,
    required this.to,
    required this.counterparty,
    this.counterpartyDetail,
    this.note,
    required this.occurredAt,
    this.entryId,
    required this.category,
  });

  final String id;
  final String kind;
  /// Which way the money went, from the perspective of the asking user.
  final String direction;
  final String status;
  final String asset;
  final String amount;
  final String fee;
  /// amount + fee for money leaving, amount for money arriving.
  final String total;
  /// **Both** sides, always. A movement has two parties and a record that names only one cannot answer "who paid whom" — which is the first question anyone asks of a receipt, and the reason the old single `counterparty` field was wrong rather than merely thin.
  final ActivityParty from;
  final ActivityParty to;
  /// The other side, for a list row that has no room for both.
  final String counterparty;
  final String? counterpartyDetail;
  final String? note;
  final String occurredAt;
  final String? entryId;
  /// Sub-kind for the UI: p2p, request, link, scheduled, wire, instant…
  final String category;

  factory ActivityItem.fromJson(Map<String, dynamic> j) => ActivityItem(
        id: j['id'] as String,
        kind: j['kind'] as String,
        direction: j['direction'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        total: j['total'] as String,
        from: ActivityParty.fromJson(j['from'] as Map<String, dynamic>),
        to: ActivityParty.fromJson(j['to'] as Map<String, dynamic>),
        counterparty: j['counterparty'] as String,
        counterpartyDetail: j['counterpartyDetail'] == null ? null : j['counterpartyDetail'] as String,
        note: j['note'] == null ? null : j['note'] as String,
        occurredAt: j['occurredAt'] as String,
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        category: j['category'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Counterparty {
  const Counterparty({
    required this.userId,
    required this.displayName,
    this.tag,
    this.lastAt,
    required this.count,
    this.direction,
    required this.favorite,
  });

  final String userId;
  final String displayName;
  /// The `@tag`, without the `@`. Null for a user who never claimed one. Present because a picker entry has to be *payable*: `/payments/p2p` takes a handle, and `parseHandle` accepts a tag, an email or a phone — never a raw user id. Without this the recipient picker could show someone and then had no way to address them, which is precisely what it did.
  final String? tag;
  /// When they were last transacted with. Absent for a favourite never paid.
  final String? lastAt;
  /// How many settled payments in either direction.
  final int count;
  final String? direction;
  final bool favorite;

  factory Counterparty.fromJson(Map<String, dynamic> j) => Counterparty(
        userId: j['userId'] as String,
        displayName: j['displayName'] as String,
        tag: j['tag'] == null ? null : j['tag'] as String,
        lastAt: j['lastAt'] == null ? null : j['lastAt'] as String,
        count: (j['count'] as num).toInt(),
        direction: j['direction'] == null ? null : j['direction'] as String,
        favorite: j['favorite'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Beneficiary {
  const Beneficiary({
    required this.iban,
    required this.formatted,
    required this.title,
    this.bank,
  });

  final String iban;
  final String formatted;
  final String title;
  final String? bank;

  factory Beneficiary.fromJson(Map<String, dynamic> j) => Beneficiary(
        iban: j['iban'] as String,
        formatted: j['formatted'] as String,
        title: j['title'] as String,
        bank: j['bank'] == null ? null : j['bank'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Timeline {
  const Timeline({
    required this.status,
    this.reason,
    required this.at,
  });

  final String status;
  final String? reason;
  final String at;

  factory Timeline.fromJson(Map<String, dynamic> j) => Timeline(
        status: j['status'] as String,
        reason: j['reason'] == null ? null : j['reason'] as String,
        at: j['at'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Transfer {
  const Transfer({
    required this.id,
    required this.rail,
    required this.status,
    required this.asset,
    required this.amount,
    required this.fee,
    required this.total,
    required this.beneficiary,
    this.externalRef,
    this.etaAt,
    this.failureReason,
    required this.createdAt,
    required this.timeline,
  });

  final String id;
  final String rail;
  final String status;
  final String asset;
  final String amount;
  final String fee;
  final String total;
  final Beneficiary beneficiary;
  final String? externalRef;
  final String? etaAt;
  final String? failureReason;
  final String createdAt;
  final List<Timeline> timeline;

  factory Transfer.fromJson(Map<String, dynamic> j) => Transfer(
        id: j['id'] as String,
        rail: j['rail'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        total: j['total'] as String,
        beneficiary: Beneficiary.fromJson(j['beneficiary'] as Map<String, dynamic>),
        externalRef: j['externalRef'] == null ? null : j['externalRef'] as String,
        etaAt: j['etaAt'] == null ? null : j['etaAt'] as String,
        failureReason: j['failureReason'] == null ? null : j['failureReason'] as String,
        createdAt: j['createdAt'] as String,
        timeline: (j['timeline'] as List<dynamic>).map((e) => Timeline.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ScheduleRule {
  const ScheduleRule({
    required this.freq,
    required this.interval,
    required this.hour,
    required this.minute,
    required this.timezone,
    this.weekday,
    this.dayOfMonth,
    this.month,
  });

  final String freq;
  /// Every `interval` periods: 2 + weekly = fortnightly. Ignored for `once`.
  final int interval;
  /// Local wall-clock hour, 0–23, in `timezone`.
  final int hour;
  /// Local wall-clock minute, 0–59.
  final int minute;
  /// IANA zone, e.g. `Asia/Karachi`.
  final String timezone;
  /// 0=Sunday … 6=Saturday. Required for `weekly`.
  final int? weekday;
  /// 1–31. Required for `monthly` and `yearly`; clamps to month length.
  final int? dayOfMonth;
  /// 1–12. Required for `yearly`.
  final int? month;

  factory ScheduleRule.fromJson(Map<String, dynamic> j) => ScheduleRule(
        freq: j['freq'] as String,
        interval: (j['interval'] as num).toInt(),
        hour: (j['hour'] as num).toInt(),
        minute: (j['minute'] as num).toInt(),
        timezone: j['timezone'] as String,
        weekday: j['weekday'] == null ? null : (j['weekday'] as num).toInt(),
        dayOfMonth: j['dayOfMonth'] == null ? null : (j['dayOfMonth'] as num).toInt(),
        month: j['month'] == null ? null : (j['month'] as num).toInt(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Recipient {
  const Recipient({
    required this.handle,
    this.displayName,
  });

  final String handle;
  final String? displayName;

  factory Recipient.fromJson(Map<String, dynamic> j) => Recipient(
        handle: j['handle'] as String,
        displayName: j['displayName'] == null ? null : j['displayName'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Schedule {
  const Schedule({
    required this.id,
    required this.status,
    this.name,
    required this.summary,
    required this.rule,
    required this.asset,
    required this.amount,
    required this.recipient,
    required this.startAt,
    this.endAt,
    this.maxOccurrences,
    required this.occurrences,
    this.nextRunAt,
    this.nextRunLocal,
    required this.timezone,
    this.lastRunAt,
    this.note,
    required this.createdAt,
  });

  final String id;
  final String status;
  final String? name;
  /// The rule in English, for API callers and logs. Screens describe `rule` in their own language.
  final String summary;
  /// The rule itself, so a client can phrase it in the reader's language. Added in the Phase 0–7 audit: `summary` is English, and both apps printed it verbatim inside Urdu screens ("Monthly on the 1st at 09:00" under an Urdu heading). Translating a sentence the server composed would mean parsing it back; sending the fields it was composed from is the honest fix.
  final ScheduleRule rule;
  final String asset;
  final String amount;
  final Recipient recipient;
  final String startAt;
  final String? endAt;
  final int? maxOccurrences;
  final int occurrences;
  final String? nextRunAt;
  /// `nextRunAt` as wall-clock time in the schedule's own zone, `YYYY-MM-DDTHH:mm` with no offset — deliberately not an instant. Clients were rendering `nextRunAt` with the *device's* timezone, which produced a schedule captioned "Monthly on the 1st at 09:00" sitting directly above the line "Next on 31/8". Both came from this object and they contradicted each other, because 09:00 Asia/Karachi is 04:00Z and any reviewer west of UTC+4 sees the previous day. The zone is the whole reason this service stores an IANA name instead of an instant, so the conversion belongs here, next to `describe()`, and not in three separate clients each free to get it wrong differently.
  final String? nextRunLocal;
  /// IANA zone the schedule runs in, so a client can say *which* 9am it means.
  final String timezone;
  final String? lastRunAt;
  final String? note;
  final String createdAt;

  factory Schedule.fromJson(Map<String, dynamic> j) => Schedule(
        id: j['id'] as String,
        status: j['status'] as String,
        name: j['name'] == null ? null : j['name'] as String,
        summary: j['summary'] as String,
        rule: ScheduleRule.fromJson(j['rule'] as Map<String, dynamic>),
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        recipient: Recipient.fromJson(j['recipient'] as Map<String, dynamic>),
        startAt: j['startAt'] as String,
        endAt: j['endAt'] == null ? null : j['endAt'] as String,
        maxOccurrences: j['maxOccurrences'] == null ? null : (j['maxOccurrences'] as num).toInt(),
        occurrences: (j['occurrences'] as num).toInt(),
        nextRunAt: j['nextRunAt'] == null ? null : j['nextRunAt'] as String,
        nextRunLocal: j['nextRunLocal'] == null ? null : j['nextRunLocal'] as String,
        timezone: j['timezone'] as String,
        lastRunAt: j['lastRunAt'] == null ? null : j['lastRunAt'] as String,
        note: j['note'] == null ? null : j['note'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RequestItem {
  const RequestItem({
    required this.id,
    this.payeeUserId,
    this.payeeName,
    required this.amount,
    required this.status,
    this.paymentId,
    required this.reminderCount,
  });

  final String id;
  final String? payeeUserId;
  final String? payeeName;
  final String amount;
  final String status;
  final String? paymentId;
  final int reminderCount;

  factory RequestItem.fromJson(Map<String, dynamic> j) => RequestItem(
        id: j['id'] as String,
        payeeUserId: j['payeeUserId'] == null ? null : j['payeeUserId'] as String,
        payeeName: j['payeeName'] == null ? null : j['payeeName'] as String,
        amount: j['amount'] as String,
        status: j['status'] as String,
        paymentId: j['paymentId'] == null ? null : j['paymentId'] as String,
        reminderCount: (j['reminderCount'] as num).toInt(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class MoneyRequest {
  const MoneyRequest({
    required this.id,
    required this.kind,
    required this.status,
    required this.asset,
    required this.total,
    this.splitMethod,
    this.note,
    required this.requesterUserId,
    this.requesterName,
    this.expiresAt,
    required this.createdAt,
    required this.items,
    required this.paidTotal,
  });

  final String id;
  final String kind;
  final String status;
  final String asset;
  final String total;
  final String? splitMethod;
  final String? note;
  final String requesterUserId;
  final String? requesterName;
  final String? expiresAt;
  final String createdAt;
  final List<RequestItem> items;
  /// Settled so far, for the progress bar on `/request/[id]`.
  final String paidTotal;

  factory MoneyRequest.fromJson(Map<String, dynamic> j) => MoneyRequest(
        id: j['id'] as String,
        kind: j['kind'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        total: j['total'] as String,
        splitMethod: j['splitMethod'] == null ? null : j['splitMethod'] as String,
        note: j['note'] == null ? null : j['note'] as String,
        requesterUserId: j['requesterUserId'] as String,
        requesterName: j['requesterName'] == null ? null : j['requesterName'] as String,
        expiresAt: j['expiresAt'] == null ? null : j['expiresAt'] as String,
        createdAt: j['createdAt'] as String,
        items: (j['items'] as List<dynamic>).map((e) => RequestItem.fromJson(e as Map<String, dynamic>)).toList(),
        paidTotal: j['paidTotal'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PublicLink {
  const PublicLink({
    required this.linkId,
    required this.payeeName,
    required this.asset,
    this.amount,
    this.title,
    this.note,
    required this.reusable,
    required this.status,
    required this.expiresAt,
    required this.guestMaxAmount,
  });

  final String linkId;
  final String payeeName;
  final String asset;
  /// Null when the payer chooses the amount.
  final String? amount;
  final String? title;
  final String? note;
  final bool reusable;
  final String status;
  final String expiresAt;
  /// Ceiling a guest may pay, so the page can validate before submitting.
  final String guestMaxAmount;

  factory PublicLink.fromJson(Map<String, dynamic> j) => PublicLink(
        linkId: j['linkId'] as String,
        payeeName: j['payeeName'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        title: j['title'] == null ? null : j['title'] as String,
        note: j['note'] == null ? null : j['note'] as String,
        reusable: j['reusable'] as bool,
        status: j['status'] as String,
        expiresAt: j['expiresAt'] as String,
        guestMaxAmount: j['guestMaxAmount'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PaymentLink {
  const PaymentLink({
    required this.linkId,
    required this.payeeName,
    required this.asset,
    this.amount,
    this.title,
    this.note,
    required this.reusable,
    required this.status,
    required this.expiresAt,
    required this.guestMaxAmount,
    required this.url,
    required this.token,
    required this.paidCount,
    required this.paidTotal,
    required this.createdAt,
  });

  final String linkId;
  final String payeeName;
  final String asset;
  /// Null when the payer chooses the amount.
  final String? amount;
  final String? title;
  final String? note;
  final bool reusable;
  final String status;
  final String expiresAt;
  /// Ceiling a guest may pay, so the page can validate before submitting.
  final String guestMaxAmount;
  final String url;
  final String token;
  final int paidCount;
  final String paidTotal;
  final String createdAt;

  factory PaymentLink.fromJson(Map<String, dynamic> j) => PaymentLink(
        linkId: j['linkId'] as String,
        payeeName: j['payeeName'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] == null ? null : j['amount'] as String,
        title: j['title'] == null ? null : j['title'] as String,
        note: j['note'] == null ? null : j['note'] as String,
        reusable: j['reusable'] as bool,
        status: j['status'] as String,
        expiresAt: j['expiresAt'] as String,
        guestMaxAmount: j['guestMaxAmount'] as String,
        url: j['url'] as String,
        token: j['token'] as String,
        paidCount: (j['paidCount'] as num).toInt(),
        paidTotal: j['paidTotal'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PaymentRecipient {
  const PaymentRecipient({
    required this.userId,
    required this.displayName,
    this.tag,
  });

  final String userId;
  final String displayName;
  final String? tag;

  factory PaymentRecipient.fromJson(Map<String, dynamic> j) => PaymentRecipient(
        userId: j['userId'] as String,
        displayName: j['displayName'] as String,
        tag: j['tag'] == null ? null : j['tag'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Payment {
  const Payment({
    required this.id,
    required this.status,
    required this.asset,
    required this.amount,
    required this.fee,
    this.note,
    this.entryId,
    required this.recipient,
    required this.createdAt,
    required this.replayed,
  });

  final String id;
  final String status;
  final String asset;
  final String amount;
  final String fee;
  final String? note;
  final String? entryId;
  final PaymentRecipient recipient;
  final String createdAt;
  /// True when this response replayed an earlier request rather than moving money.
  final bool replayed;

  factory Payment.fromJson(Map<String, dynamic> j) => Payment(
        id: j['id'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        note: j['note'] == null ? null : j['note'] as String,
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        recipient: PaymentRecipient.fromJson(j['recipient'] as Map<String, dynamic>),
        createdAt: j['createdAt'] as String,
        replayed: j['replayed'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Biller {
  const Biller({
    required this.id,
    required this.name,
    required this.category,
    required this.referenceHint,
    required this.referenceLength,
    required this.chargesSurcharge,
    this.triggers,
  });

  final String id;
  final String name;
  final String category;
  /// Human hint shown under the reference field, e.g. "14-digit consumer number".
  final String referenceHint;
  /// Reference length the simulator accepts. A real biller validates too.
  final int referenceLength;
  /// Whether this biller charges a late surcharge after the due date.
  final bool chargesSurcharge;
  /// Sandbox reference suffixes that force an outcome, published not hidden.
  final Map<String, String>? triggers;

  factory Biller.fromJson(Map<String, dynamic> j) => Biller(
        id: j['id'] as String,
        name: j['name'] as String,
        category: j['category'] as String,
        referenceHint: j['referenceHint'] as String,
        referenceLength: (j['referenceLength'] as num).toInt(),
        chargesSurcharge: j['chargesSurcharge'] as bool,
        triggers: j['triggers'] == null ? null : (j['triggers'] as Map<String, dynamic>).map((k, v) => MapEntry(k, v as String)),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SavedBiller {
  const SavedBiller({
    required this.id,
    required this.billerId,
    required this.billerName,
    required this.category,
    required this.reference,
    this.nickname,
    required this.createdAt,
  });

  final String id;
  final String billerId;
  final String billerName;
  final String category;
  final String reference;
  final String? nickname;
  final String createdAt;

  factory SavedBiller.fromJson(Map<String, dynamic> j) => SavedBiller(
        id: j['id'] as String,
        billerId: j['billerId'] as String,
        billerName: j['billerName'] as String,
        category: j['category'] as String,
        reference: j['reference'] as String,
        nickname: j['nickname'] == null ? null : j['nickname'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Bill {
  const Bill({
    required this.id,
    required this.billerId,
    required this.billerName,
    required this.category,
    required this.reference,
    required this.customerName,
    required this.period,
    required this.asset,
    required this.amount,
    required this.surcharge,
    required this.fee,
    required this.total,
    required this.dueDate,
    required this.overdue,
    required this.alreadyPaid,
    required this.status,
    this.entryId,
    this.paidAt,
    required this.createdAt,
    required this.replayed,
  });

  final String id;
  final String billerId;
  final String billerName;
  final String category;
  final String reference;
  final String customerName;
  final String period;
  final String asset;
  /// Bill plus surcharge, in major units — what the biller receives.
  final String amount;
  /// The late portion of `amount`. "0.00" when not overdue.
  final String surcharge;
  /// Platform convenience fee, charged on top of `amount`.
  final String fee;
  /// `amount + fee` — what leaves the wallet.
  final String total;
  final String dueDate;
  final bool overdue;
  /// The biller reports this settled elsewhere — at a counter, by direct debit, by somebody else in the household. A state screen 36 has to render, and the one thing auto-pay must never pay.
  final bool alreadyPaid;
  final String status;
  final String? entryId;
  final String? paidAt;
  final String createdAt;
  /// True when this response replayed an earlier payment rather than moving money.
  final bool replayed;

  factory Bill.fromJson(Map<String, dynamic> j) => Bill(
        id: j['id'] as String,
        billerId: j['billerId'] as String,
        billerName: j['billerName'] as String,
        category: j['category'] as String,
        reference: j['reference'] as String,
        customerName: j['customerName'] as String,
        period: j['period'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        surcharge: j['surcharge'] as String,
        fee: j['fee'] as String,
        total: j['total'] as String,
        dueDate: j['dueDate'] as String,
        overdue: j['overdue'] as bool,
        alreadyPaid: j['alreadyPaid'] as bool,
        status: j['status'] as String,
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        paidAt: j['paidAt'] == null ? null : j['paidAt'] as String,
        createdAt: j['createdAt'] as String,
        replayed: j['replayed'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Operator {
  const Operator({
    required this.id,
    required this.name,
    required this.country,
    required this.dialCode,
    required this.prefixes,
    required this.minAmount,
    required this.maxAmount,
    this.triggers,
  });

  final String id;
  final String name;
  /// ISO-3166 alpha-2. Anything other than the home country is international.
  final String country;
  /// E.164 country calling code, without the `+`.
  final String dialCode;
  final List<String> prefixes;
  /// Major units. The `*Minor` bigints stay inside the gateway.
  final String minAmount;
  final String maxAmount;
  /// Sandbox triggers, present on the first row only — as the biller directory does.
  final Map<String, String>? triggers;

  factory Operator.fromJson(Map<String, dynamic> j) => Operator(
        id: j['id'] as String,
        name: j['name'] as String,
        country: j['country'] as String,
        dialCode: j['dialCode'] as String,
        prefixes: (j['prefixes'] as List<dynamic>).map((e) => e as String).toList(),
        minAmount: j['minAmount'] as String,
        maxAmount: j['maxAmount'] as String,
        triggers: j['triggers'] == null ? null : (j['triggers'] as Map<String, dynamic>).map((k, v) => MapEntry(k, v as String)),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Bundle {
  const Bundle({
    required this.id,
    required this.operatorId,
    required this.name,
    required this.kind,
    required this.summary,
    required this.validityDays,
    required this.price,
  });

  final String id;
  final String operatorId;
  final String name;
  final String kind;
  /// Human summary — "12 GB + 300 mins", already localised upstream.
  final String summary;
  final int validityDays;
  final String price;

  factory Bundle.fromJson(Map<String, dynamic> j) => Bundle(
        id: j['id'] as String,
        operatorId: j['operatorId'] as String,
        name: j['name'] as String,
        kind: j['kind'] as String,
        summary: j['summary'] as String,
        validityDays: (j['validityDays'] as num).toInt(),
        price: j['price'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Topup {
  const Topup({
    required this.id,
    required this.operatorId,
    required this.operatorName,
    required this.msisdn,
    this.bundleId,
    this.bundleName,
    required this.international,
    required this.asset,
    required this.amount,
    required this.fee,
    required this.total,
    required this.status,
    this.operatorRef,
    this.entryId,
    required this.createdAt,
    required this.replayed,
  });

  final String id;
  final String operatorId;
  final String operatorName;
  final String msisdn;
  final String? bundleId;
  final String? bundleName;
  final bool international;
  final String asset;
  /// What the operator receives.
  final String amount;
  final String fee;
  /// amount + fee — what leaves the wallet.
  final String total;
  final String status;
  final String? operatorRef;
  final String? entryId;
  final String createdAt;
  final bool replayed;

  factory Topup.fromJson(Map<String, dynamic> j) => Topup(
        id: j['id'] as String,
        operatorId: j['operatorId'] as String,
        operatorName: j['operatorName'] as String,
        msisdn: j['msisdn'] as String,
        bundleId: j['bundleId'] == null ? null : j['bundleId'] as String,
        bundleName: j['bundleName'] == null ? null : j['bundleName'] as String,
        international: j['international'] as bool,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        total: j['total'] as String,
        status: j['status'] as String,
        operatorRef: j['operatorRef'] == null ? null : j['operatorRef'] as String,
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        createdAt: j['createdAt'] as String,
        replayed: j['replayed'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CorridorDelivery {
  const CorridorDelivery({
    required this.method,
    required this.estimatedMinutes,
    required this.available,
  });

  final String method;
  final int estimatedMinutes;
  final bool available;

  factory CorridorDelivery.fromJson(Map<String, dynamic> j) => CorridorDelivery(
        method: j['method'] as String,
        estimatedMinutes: (j['estimatedMinutes'] as num).toInt(),
        available: j['available'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Corridor {
  const Corridor({
    required this.id,
    required this.sendCountry,
    required this.receiveCountry,
    required this.sendAsset,
    required this.receiveAsset,
    required this.spreadBps,
    required this.delivery,
    this.triggers,
  });

  final String id;
  final String sendCountry;
  final String receiveCountry;
  final String sendAsset;
  final String receiveAsset;
  final int spreadBps;
  final List<CorridorDelivery> delivery;
  /// Sandbox triggers, on the first row only — as the biller directory does.
  final Map<String, String>? triggers;

  factory Corridor.fromJson(Map<String, dynamic> j) => Corridor(
        id: j['id'] as String,
        sendCountry: j['sendCountry'] as String,
        receiveCountry: j['receiveCountry'] as String,
        sendAsset: j['sendAsset'] as String,
        receiveAsset: j['receiveAsset'] as String,
        spreadBps: (j['spreadBps'] as num).toInt(),
        delivery: (j['delivery'] as List<dynamic>).map((e) => CorridorDelivery.fromJson(e as Map<String, dynamic>)).toList(),
        triggers: j['triggers'] == null ? null : (j['triggers'] as Map<String, dynamic>).map((k, v) => MapEntry(k, v as String)),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class QuoteOption {
  const QuoteOption({
    required this.quoteId,
    required this.delivery,
    required this.available,
    required this.sendAmount,
    required this.fee,
    required this.receiveAmount,
    required this.rate,
    required this.midRate,
    required this.spreadBps,
    required this.estimatedMinutes,
    required this.expiresAt,
  });

  final String quoteId;
  final String delivery;
  final bool available;
  final String sendAmount;
  final String fee;
  final String receiveAmount;
  final String rate;
  final String midRate;
  final int spreadBps;
  final int estimatedMinutes;
  final String expiresAt;

  factory QuoteOption.fromJson(Map<String, dynamic> j) => QuoteOption(
        quoteId: j['quoteId'] as String,
        delivery: j['delivery'] as String,
        available: j['available'] as bool,
        sendAmount: j['sendAmount'] as String,
        fee: j['fee'] as String,
        receiveAmount: j['receiveAmount'] as String,
        rate: j['rate'] as String,
        midRate: j['midRate'] as String,
        spreadBps: (j['spreadBps'] as num).toInt(),
        estimatedMinutes: (j['estimatedMinutes'] as num).toInt(),
        expiresAt: j['expiresAt'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RemittanceStage {
  const RemittanceStage({
    required this.status,
    this.stage,
    this.reason,
    required this.at,
  });

  final String status;
  final String? stage;
  final String? reason;
  final String at;

  factory RemittanceStage.fromJson(Map<String, dynamic> j) => RemittanceStage(
        status: j['status'] as String,
        stage: j['stage'] == null ? null : j['stage'] as String,
        reason: j['reason'] == null ? null : j['reason'] as String,
        at: j['at'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Remittance {
  const Remittance({
    required this.id,
    required this.corridorId,
    required this.sendAsset,
    required this.receiveAsset,
    required this.delivery,
    required this.sendAmount,
    required this.fee,
    required this.receiveAmount,
    required this.rate,
    required this.recipientName,
    required this.recipientDetail,
    required this.status,
    this.partnerRef,
    this.complianceReason,
    this.failureReason,
    required this.createdAt,
    this.deliveredAt,
    required this.timeline,
    required this.stages,
  });

  final String id;
  final String corridorId;
  final String sendAsset;
  final String receiveAsset;
  final String delivery;
  final String sendAmount;
  final String fee;
  final String receiveAmount;
  final String rate;
  final String recipientName;
  final String recipientDetail;
  final String status;
  final String? partnerRef;
  final String? complianceReason;
  final String? failureReason;
  final String createdAt;
  final String? deliveredAt;
  /// The tracking timeline, in corridor-specific stage names (screen 44).
  final List<RemittanceStage> timeline;
  /// Every stage this corridor will pass through, so the UI can show what is left.
  final List<String> stages;

  factory Remittance.fromJson(Map<String, dynamic> j) => Remittance(
        id: j['id'] as String,
        corridorId: j['corridorId'] as String,
        sendAsset: j['sendAsset'] as String,
        receiveAsset: j['receiveAsset'] as String,
        delivery: j['delivery'] as String,
        sendAmount: j['sendAmount'] as String,
        fee: j['fee'] as String,
        receiveAmount: j['receiveAmount'] as String,
        rate: j['rate'] as String,
        recipientName: j['recipientName'] as String,
        recipientDetail: j['recipientDetail'] as String,
        status: j['status'] as String,
        partnerRef: j['partnerRef'] == null ? null : j['partnerRef'] as String,
        complianceReason: j['complianceReason'] == null ? null : j['complianceReason'] as String,
        failureReason: j['failureReason'] == null ? null : j['failureReason'] as String,
        createdAt: j['createdAt'] as String,
        deliveredAt: j['deliveredAt'] == null ? null : j['deliveredAt'] as String,
        timeline: (j['timeline'] as List<dynamic>).map((e) => RemittanceStage.fromJson(e as Map<String, dynamic>)).toList(),
        stages: (j['stages'] as List<dynamic>).map((e) => e as String).toList(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Term {
  const Term({
    required this.days,
    required this.rateBps,
    required this.maturesAt,
    required this.principal,
    required this.accrued,
    required this.projected,
  });

  final int days;
  final int rateBps;
  final String maturesAt;
  final String principal;
  final String accrued;
  final String projected;

  factory Term.fromJson(Map<String, dynamic> j) => Term(
        days: (j['days'] as num).toInt(),
        rateBps: (j['rateBps'] as num).toInt(),
        maturesAt: j['maturesAt'] as String,
        principal: j['principal'] as String,
        accrued: j['accrued'] as String,
        projected: j['projected'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Pocket {
  const Pocket({
    required this.id,
    required this.name,
    required this.asset,
    required this.kind,
    required this.status,
    required this.balance,
    this.goal,
    this.targetDate,
    this.progress,
    this.term,
    required this.createdAt,
    this.closedAt,
  });

  final String id;
  final String name;
  final String asset;
  final String kind;
  final String status;
  /// Read from the ledger, never stored — see the migration.
  final String balance;
  final String? goal;
  final String? targetDate;
  /// 0–100, capped. Null when there is no goal to make progress against.
  final int? progress;
  final Term? term;
  final String createdAt;
  final String? closedAt;

  factory Pocket.fromJson(Map<String, dynamic> j) => Pocket(
        id: j['id'] as String,
        name: j['name'] as String,
        asset: j['asset'] as String,
        kind: j['kind'] as String,
        status: j['status'] as String,
        balance: j['balance'] as String,
        goal: j['goal'] == null ? null : j['goal'] as String,
        targetDate: j['targetDate'] == null ? null : j['targetDate'] as String,
        progress: j['progress'] == null ? null : (j['progress'] as num).toInt(),
        term: j['term'] == null ? null : Term.fromJson(j['term'] as Map<String, dynamic>),
        createdAt: j['createdAt'] as String,
        closedAt: j['closedAt'] == null ? null : j['closedAt'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SpendCategory {
  const SpendCategory({
    required this.slug,
    required this.label,
    required this.labelUr,
    this.parent,
    required this.isSpending,
    required this.isIncome,
  });

  final String slug;
  final String label;
  final String labelUr;
  final String? parent;
  final bool isSpending;
  final bool isIncome;

  factory SpendCategory.fromJson(Map<String, dynamic> j) => SpendCategory(
        slug: j['slug'] as String,
        label: j['label'] as String,
        labelUr: j['labelUr'] as String,
        parent: j['parent'] == null ? null : j['parent'] as String,
        isSpending: j['isSpending'] as bool,
        isIncome: j['isIncome'] as bool,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Categories {
  const Categories({
    required this.slug,
    required this.label,
    required this.labelUr,
    this.parent,
    required this.total,
    required this.share,
    required this.count,
  });

  final String slug;
  final String label;
  final String labelUr;
  final String? parent;
  final String total;
  final int share;
  final int count;

  factory Categories.fromJson(Map<String, dynamic> j) => Categories(
        slug: j['slug'] as String,
        label: j['label'] as String,
        labelUr: j['labelUr'] as String,
        parent: j['parent'] == null ? null : j['parent'] as String,
        total: j['total'] as String,
        share: (j['share'] as num).toInt(),
        count: (j['count'] as num).toInt(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Excluded {
  const Excluded({
    required this.slug,
    required this.label,
    required this.total,
  });

  final String slug;
  final String label;
  final String total;

  factory Excluded.fromJson(Map<String, dynamic> j) => Excluded(
        slug: j['slug'] as String,
        label: j['label'] as String,
        total: j['total'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Merchants {
  const Merchants({
    required this.name,
    required this.total,
    required this.count,
  });

  final String name;
  final String total;
  final int count;

  factory Merchants.fromJson(Map<String, dynamic> j) => Merchants(
        name: j['name'] as String,
        total: j['total'] as String,
        count: (j['count'] as num).toInt(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SpendView {
  const SpendView({
    required this.from,
    required this.to,
    required this.currency,
    required this.total,
    required this.categories,
    required this.excluded,
    required this.merchants,
  });

  final String from;
  final String to;
  final String currency;
  final String total;
  final List<Categories> categories;
  final List<Excluded> excluded;
  final List<Merchants> merchants;

  factory SpendView.fromJson(Map<String, dynamic> j) => SpendView(
        from: j['from'] as String,
        to: j['to'] as String,
        currency: j['currency'] as String,
        total: j['total'] as String,
        categories: (j['categories'] as List<dynamic>).map((e) => Categories.fromJson(e as Map<String, dynamic>)).toList(),
        excluded: (j['excluded'] as List<dynamic>).map((e) => Excluded.fromJson(e as Map<String, dynamic>)).toList(),
        merchants: (j['merchants'] as List<dynamic>).map((e) => Merchants.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CashflowMonth {
  const CashflowMonth({
    required this.month,
    required this.inflow,
    required this.out,
    required this.spent,
    required this.net,
  });

  final String month;
  /// JSON key: `in`.
  final String inflow;
  final String out;
  final String spent;
  final String net;

  factory CashflowMonth.fromJson(Map<String, dynamic> j) => CashflowMonth(
        month: j['month'] as String,
        inflow: j['in'] as String,
        out: j['out'] as String,
        spent: j['spent'] as String,
        net: j['net'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CategorisedTx {
  const CategorisedTx({
    required this.kind,
    required this.id,
    required this.category,
    required this.source,
    required this.confidence,
    required this.needsReview,
    this.reason,
    required this.direction,
    required this.asset,
    required this.amountMinor,
    this.counterparty,
    required this.occurredAt,
  });

  final String kind;
  final String id;
  final String category;
  final String source;
  final int confidence;
  final bool needsReview;
  final String? reason;
  final String direction;
  final String asset;
  final String amountMinor;
  final String? counterparty;
  final String occurredAt;

  factory CategorisedTx.fromJson(Map<String, dynamic> j) => CategorisedTx(
        kind: j['kind'] as String,
        id: j['id'] as String,
        category: j['category'] as String,
        source: j['source'] as String,
        confidence: (j['confidence'] as num).toInt(),
        needsReview: j['needsReview'] as bool,
        reason: j['reason'] == null ? null : j['reason'] as String,
        direction: j['direction'] as String,
        asset: j['asset'] as String,
        amountMinor: j['amountMinor'] as String,
        counterparty: j['counterparty'] == null ? null : j['counterparty'] as String,
        occurredAt: j['occurredAt'] as String,
      );
}

/// Generated from the payments service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Budget {
  const Budget({
    required this.id,
    required this.category,
    required this.period,
    required this.asset,
    required this.amount,
    required this.spent,
    required this.remaining,
    required this.usedPercent,
    required this.overBudget,
  });

  final String id;
  final String category;
  final String period;
  final String asset;
  final String amount;
  final String spent;
  final String remaining;
  final int usedPercent;
  final bool overBudget;

  factory Budget.fromJson(Map<String, dynamic> j) => Budget(
        id: j['id'] as String,
        category: j['category'] as String,
        period: j['period'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        spent: j['spent'] as String,
        remaining: j['remaining'] as String,
        usedPercent: (j['usedPercent'] as num).toInt(),
        overBudget: j['overBudget'] as bool,
      );
}

