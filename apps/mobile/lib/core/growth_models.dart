// GENERATED FILE — DO NOT EDIT.
//
// Produced by `node scripts/gen-dart-models.mjs` from the engagement service's
// own view interfaces. Regenerate after any change to those interfaces; do
// not hand-edit, or the mobile app will drift from the API the way the web
// client did in P3.9 — eleven separate field-name mismatches, none of which
// a type checker could see.
//
// Source of truth: services/engagement/src/**

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentParent {
  const AgentParent({
    required this.id,
    required this.agentCode,
    this.businessName,
  });

  final String id;
  final String agentCode;
  final String? businessName;

  factory AgentParent.fromJson(Map<String, dynamic> j) => AgentParent(
        id: j['id'] as String,
        agentCode: j['agentCode'] as String,
        businessName: j['businessName'] == null ? null : j['businessName'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentBalances {
  const AgentBalances({
    required this.asset,
    required this.float,
    required this.commission,
    required this.lowFloat,
  });

  final String asset;
  final String float;
  final String commission;
  final bool lowFloat;

  factory AgentBalances.fromJson(Map<String, dynamic> j) => AgentBalances(
        asset: j['asset'] as String,
        float: j['float'] as String,
        commission: j['commission'] as String,
        lowFloat: j['lowFloat'] as bool,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentDocument {
  const AgentDocument({
    required this.id,
    required this.kind,
    required this.fileName,
    required this.contentType,
    required this.size,
    required this.uploadedAt,
  });

  final String id;
  final String kind;
  final String fileName;
  final String contentType;
  final int size;
  final String uploadedAt;

  factory AgentDocument.fromJson(Map<String, dynamic> j) => AgentDocument(
        id: j['id'] as String,
        kind: j['kind'] as String,
        fileName: j['fileName'] as String,
        contentType: j['contentType'] as String,
        size: (j['size'] as num).toInt(),
        uploadedAt: j['uploadedAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentAccount {
  const AgentAccount({
    required this.id,
    required this.agentCode,
    required this.qrPayload,
    required this.status,
    required this.requestedKind,
    this.kind,
    required this.ownerUserId,
    this.businessName,
    this.shopAddress,
    this.city,
    this.phone,
    this.parent,
    required this.invited,
    required this.documents,
    this.agreementAcceptedAt,
    this.submittedAt,
    this.decidedAt,
    this.decisionNote,
    required this.subAgentCount,
    this.balances,
    required this.createdAt,
  });

  final String id;
  final String agentCode;
  final String qrPayload;
  final String status;
  final String requestedKind;
  final String? kind;
  final String ownerUserId;
  final String? businessName;
  final String? shopAddress;
  final String? city;
  final String? phone;
  final AgentParent? parent;
  final bool invited;
  final List<AgentDocument> documents;
  final String? agreementAcceptedAt;
  final String? submittedAt;
  final String? decidedAt;
  final String? decisionNote;
  final int subAgentCount;
  final AgentBalances? balances;
  final String createdAt;

  factory AgentAccount.fromJson(Map<String, dynamic> j) => AgentAccount(
        id: j['id'] as String,
        agentCode: j['agentCode'] as String,
        qrPayload: j['qrPayload'] as String,
        status: j['status'] as String,
        requestedKind: j['requestedKind'] as String,
        kind: j['kind'] == null ? null : j['kind'] as String,
        ownerUserId: j['ownerUserId'] as String,
        businessName: j['businessName'] == null ? null : j['businessName'] as String,
        shopAddress: j['shopAddress'] == null ? null : j['shopAddress'] as String,
        city: j['city'] == null ? null : j['city'] as String,
        phone: j['phone'] == null ? null : j['phone'] as String,
        parent: j['parent'] == null ? null : AgentParent.fromJson(j['parent'] as Map<String, dynamic>),
        invited: j['invited'] as bool,
        documents: (j['documents'] as List<dynamic>).map((e) => AgentDocument.fromJson(e as Map<String, dynamic>)).toList(),
        agreementAcceptedAt: j['agreementAcceptedAt'] == null ? null : j['agreementAcceptedAt'] as String,
        submittedAt: j['submittedAt'] == null ? null : j['submittedAt'] as String,
        decidedAt: j['decidedAt'] == null ? null : j['decidedAt'] as String,
        decisionNote: j['decisionNote'] == null ? null : j['decisionNote'] as String,
        subAgentCount: (j['subAgentCount'] as num).toInt(),
        balances: j['balances'] == null ? null : AgentBalances.fromJson(j['balances'] as Map<String, dynamic>),
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentMe {
  const AgentMe({
    this.agent,
    required this.eligible,
    required this.tier,
  });

  final AgentAccount? agent;
  final bool eligible;
  final String tier;

  factory AgentMe.fromJson(Map<String, dynamic> j) => AgentMe(
        agent: j['agent'] == null ? null : AgentAccount.fromJson(j['agent'] as Map<String, dynamic>),
        eligible: j['eligible'] as bool,
        tier: j['tier'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentTx {
  const AgentTx({
    required this.id,
    required this.kind,
    required this.status,
    required this.direction,
    required this.asset,
    required this.amount,
    required this.fee,
    required this.commission,
    required this.superAgentCommission,
    this.counterpartyAgentId,
    this.customerUserId,
    this.customerLabel,
    required this.total,
    this.codeExpiresAt,
    this.attemptsLeft,
    this.entryId,
    this.failureCode,
    this.failureMessage,
    required this.createdAt,
    this.completedAt,
  });

  final String id;
  final String kind;
  final String status;
  final String direction;
  final String asset;
  final String amount;
  final String fee;
  final String commission;
  final String superAgentCommission;
  final String? counterpartyAgentId;
  final String? customerUserId;
  final String? customerLabel;
  final String total;
  final String? codeExpiresAt;
  final int? attemptsLeft;
  final String? entryId;
  final String? failureCode;
  final String? failureMessage;
  final String createdAt;
  final String? completedAt;

  factory AgentTx.fromJson(Map<String, dynamic> j) => AgentTx(
        id: j['id'] as String,
        kind: j['kind'] as String,
        status: j['status'] as String,
        direction: j['direction'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        commission: j['commission'] as String,
        superAgentCommission: j['superAgentCommission'] as String,
        counterpartyAgentId: j['counterpartyAgentId'] == null ? null : j['counterpartyAgentId'] as String,
        customerUserId: j['customerUserId'] == null ? null : j['customerUserId'] as String,
        customerLabel: j['customerLabel'] == null ? null : j['customerLabel'] as String,
        total: j['total'] as String,
        codeExpiresAt: j['codeExpiresAt'] == null ? null : j['codeExpiresAt'] as String,
        attemptsLeft: j['attemptsLeft'] == null ? null : (j['attemptsLeft'] as num).toInt(),
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        failureCode: j['failureCode'] == null ? null : j['failureCode'] as String,
        failureMessage: j['failureMessage'] == null ? null : j['failureMessage'] as String,
        createdAt: j['createdAt'] as String,
        completedAt: j['completedAt'] == null ? null : j['completedAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CashOp {
  const CashOp({
    required this.id,
    required this.kind,
    required this.status,
    required this.direction,
    required this.asset,
    required this.amount,
    required this.fee,
    required this.commission,
    required this.superAgentCommission,
    this.counterpartyAgentId,
    this.customerUserId,
    this.customerLabel,
    required this.total,
    this.codeExpiresAt,
    this.attemptsLeft,
    this.entryId,
    this.failureCode,
    this.failureMessage,
    required this.createdAt,
    this.completedAt,
    this.codeSent,
  });

  final String id;
  final String kind;
  final String status;
  final String direction;
  final String asset;
  final String amount;
  final String fee;
  final String commission;
  final String superAgentCommission;
  final String? counterpartyAgentId;
  final String? customerUserId;
  final String? customerLabel;
  final String total;
  final String? codeExpiresAt;
  final int? attemptsLeft;
  final String? entryId;
  final String? failureCode;
  final String? failureMessage;
  final String createdAt;
  final String? completedAt;
  final bool? codeSent;

  factory CashOp.fromJson(Map<String, dynamic> j) => CashOp(
        id: j['id'] as String,
        kind: j['kind'] as String,
        status: j['status'] as String,
        direction: j['direction'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        commission: j['commission'] as String,
        superAgentCommission: j['superAgentCommission'] as String,
        counterpartyAgentId: j['counterpartyAgentId'] == null ? null : j['counterpartyAgentId'] as String,
        customerUserId: j['customerUserId'] == null ? null : j['customerUserId'] as String,
        customerLabel: j['customerLabel'] == null ? null : j['customerLabel'] as String,
        total: j['total'] as String,
        codeExpiresAt: j['codeExpiresAt'] == null ? null : j['codeExpiresAt'] as String,
        attemptsLeft: j['attemptsLeft'] == null ? null : (j['attemptsLeft'] as num).toInt(),
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        failureCode: j['failureCode'] == null ? null : j['failureCode'] as String,
        failureMessage: j['failureMessage'] == null ? null : j['failureMessage'] as String,
        createdAt: j['createdAt'] as String,
        completedAt: j['completedAt'] == null ? null : j['completedAt'] as String,
        codeSent: j['codeSent'] == null ? null : j['codeSent'] as bool,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CustomerLookup {
  const CustomerLookup({
    required this.customerLabel,
    required this.eligible,
    this.reason,
  });

  final String customerLabel;
  final bool eligible;
  final String? reason;

  factory CustomerLookup.fromJson(Map<String, dynamic> j) => CustomerLookup(
        customerLabel: j['customerLabel'] as String,
        eligible: j['eligible'] as bool,
        reason: j['reason'] == null ? null : j['reason'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CountAmount {
  const CountAmount({
    required this.count,
    required this.amount,
  });

  final int count;
  final String amount;

  factory CountAmount.fromJson(Map<String, dynamic> j) => CountAmount(
        count: (j['count'] as num).toInt(),
        amount: j['amount'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class DashboardToday {
  const DashboardToday({
    required this.cashIn,
    required this.cashOut,
    required this.commission,
  });

  final CountAmount cashIn;
  final CountAmount cashOut;
  final String commission;

  factory DashboardToday.fromJson(Map<String, dynamic> j) => DashboardToday(
        cashIn: CountAmount.fromJson(j['cashIn'] as Map<String, dynamic>),
        cashOut: CountAmount.fromJson(j['cashOut'] as Map<String, dynamic>),
        commission: j['commission'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class DashboardAlert {
  const DashboardAlert({
    required this.kind,
    required this.message,
  });

  final String kind;
  final String message;

  factory DashboardAlert.fromJson(Map<String, dynamic> j) => DashboardAlert(
        kind: j['kind'] as String,
        message: j['message'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentDashboard {
  const AgentDashboard({
    required this.agentCode,
    required this.status,
    required this.asset,
    required this.float,
    required this.commission,
    required this.lowFloat,
    required this.today,
    required this.alerts,
    required this.recent,
  });

  final String agentCode;
  final String status;
  final String asset;
  final String float;
  final String commission;
  final bool lowFloat;
  final DashboardToday today;
  final List<DashboardAlert> alerts;
  final List<AgentTx> recent;

  factory AgentDashboard.fromJson(Map<String, dynamic> j) => AgentDashboard(
        agentCode: j['agentCode'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        float: j['float'] as String,
        commission: j['commission'] as String,
        lowFloat: j['lowFloat'] as bool,
        today: DashboardToday.fromJson(j['today'] as Map<String, dynamic>),
        alerts: (j['alerts'] as List<dynamic>).map((e) => DashboardAlert.fromJson(e as Map<String, dynamic>)).toList(),
        recent: (j['recent'] as List<dynamic>).map((e) => AgentTx.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ServedBy {
  const ServedBy({
    required this.agentId,
    required this.agentCode,
    this.businessName,
  });

  final String agentId;
  final String agentCode;
  final String? businessName;

  factory ServedBy.fromJson(Map<String, dynamic> j) => ServedBy(
        agentId: j['agentId'] as String,
        agentCode: j['agentCode'] as String,
        businessName: j['businessName'] == null ? null : j['businessName'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CommissionEntry {
  const CommissionEntry({
    required this.id,
    required this.kind,
    required this.source,
    required this.earned,
    required this.amount,
    required this.fee,
    this.servedBy,
    required this.createdAt,
  });

  final String id;
  final String kind;
  final String source;
  final String earned;
  final String amount;
  final String fee;
  final ServedBy? servedBy;
  final String createdAt;

  factory CommissionEntry.fromJson(Map<String, dynamic> j) => CommissionEntry(
        id: j['id'] as String,
        kind: j['kind'] as String,
        source: j['source'] as String,
        earned: j['earned'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        servedBy: j['servedBy'] == null ? null : ServedBy.fromJson(j['servedBy'] as Map<String, dynamic>),
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CommissionBreakdown {
  const CommissionBreakdown({
    required this.cashIn,
    required this.cashOut,
    required this.network,
  });

  final String cashIn;
  final String cashOut;
  final String network;

  factory CommissionBreakdown.fromJson(Map<String, dynamic> j) => CommissionBreakdown(
        cashIn: j['cashIn'] as String,
        cashOut: j['cashOut'] as String,
        network: j['network'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CommissionSummary {
  const CommissionSummary({
    required this.asset,
    required this.allTime,
    required this.breakdown,
    required this.last7Days,
    required this.projected30Days,
  });

  final String asset;
  final String allTime;
  final CommissionBreakdown breakdown;
  final String last7Days;
  final String projected30Days;

  factory CommissionSummary.fromJson(Map<String, dynamic> j) => CommissionSummary(
        asset: j['asset'] as String,
        allTime: j['allTime'] as String,
        breakdown: CommissionBreakdown.fromJson(j['breakdown'] as Map<String, dynamic>),
        last7Days: j['last7Days'] as String,
        projected30Days: j['projected30Days'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentCustomer {
  const AgentCustomer({
    required this.customerUserId,
    required this.customerLabel,
    required this.cashIns,
    required this.cashOuts,
    required this.cashedIn,
    required this.cashedOut,
    required this.lastServedAt,
  });

  final String customerUserId;
  final String customerLabel;
  final int cashIns;
  final int cashOuts;
  final String cashedIn;
  final String cashedOut;
  final String lastServedAt;

  factory AgentCustomer.fromJson(Map<String, dynamic> j) => AgentCustomer(
        customerUserId: j['customerUserId'] as String,
        customerLabel: j['customerLabel'] as String,
        cashIns: (j['cashIns'] as num).toInt(),
        cashOuts: (j['cashOuts'] as num).toInt(),
        cashedIn: j['cashedIn'] as String,
        cashedOut: j['cashedOut'] as String,
        lastServedAt: j['lastServedAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SettlementPeriod {
  const SettlementPeriod({
    required this.from,
    this.to,
    this.lastSettlementAt,
  });

  final String from;
  final String? to;
  final String? lastSettlementAt;

  factory SettlementPeriod.fromJson(Map<String, dynamic> j) => SettlementPeriod(
        from: j['from'] as String,
        to: j['to'] == null ? null : j['to'] as String,
        lastSettlementAt: j['lastSettlementAt'] == null ? null : j['lastSettlementAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CashOutActivity {
  const CashOutActivity({
    required this.count,
    required this.amount,
    required this.fees,
  });

  final int count;
  final String amount;
  final String fees;

  factory CashOutActivity.fromJson(Map<String, dynamic> j) => CashOutActivity(
        count: (j['count'] as num).toInt(),
        amount: j['amount'] as String,
        fees: j['fees'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SettlementActivity {
  const SettlementActivity({
    required this.cashIn,
    required this.cashOut,
    required this.floatTopUps,
    required this.floatReceived,
    required this.floatGiven,
  });

  final CountAmount cashIn;
  final CashOutActivity cashOut;
  final String floatTopUps;
  final String floatReceived;
  final String floatGiven;

  factory SettlementActivity.fromJson(Map<String, dynamic> j) => SettlementActivity(
        cashIn: CountAmount.fromJson(j['cashIn'] as Map<String, dynamic>),
        cashOut: CashOutActivity.fromJson(j['cashOut'] as Map<String, dynamic>),
        floatTopUps: j['floatTopUps'] as String,
        floatReceived: j['floatReceived'] as String,
        floatGiven: j['floatGiven'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SettlementCommission {
  const SettlementCommission({
    required this.own,
    required this.network,
    required this.total,
  });

  final String own;
  final String network;
  final String total;

  factory SettlementCommission.fromJson(Map<String, dynamic> j) => SettlementCommission(
        own: j['own'] as String,
        network: j['network'] as String,
        total: j['total'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Settleable {
  const Settleable({
    required this.commission,
    required this.float,
  });

  final String commission;
  final String float;

  factory Settleable.fromJson(Map<String, dynamic> j) => Settleable(
        commission: j['commission'] as String,
        float: j['float'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReconLine {
  const ReconLine({
    required this.ledger,
    required this.expected,
    required this.difference,
  });

  final String ledger;
  final String expected;
  final String difference;

  factory ReconLine.fromJson(Map<String, dynamic> j) => ReconLine(
        ledger: j['ledger'] as String,
        expected: j['expected'] as String,
        difference: j['difference'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Reconciliation {
  const Reconciliation({
    required this.float,
    required this.commission,
    required this.inFlight,
    required this.matches,
  });

  final ReconLine float;
  final ReconLine commission;
  final int inFlight;
  final bool matches;

  factory Reconciliation.fromJson(Map<String, dynamic> j) => Reconciliation(
        float: ReconLine.fromJson(j['float'] as Map<String, dynamic>),
        commission: ReconLine.fromJson(j['commission'] as Map<String, dynamic>),
        inFlight: (j['inFlight'] as num).toInt(),
        matches: j['matches'] as bool,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SettlementRow {
  const SettlementRow({
    required this.id,
    required this.kind,
    required this.status,
    required this.direction,
    required this.asset,
    required this.amount,
    required this.fee,
    required this.commission,
    required this.superAgentCommission,
    this.counterpartyAgentId,
    this.customerUserId,
    this.customerLabel,
    required this.total,
    this.codeExpiresAt,
    this.attemptsLeft,
    this.entryId,
    this.failureCode,
    this.failureMessage,
    required this.createdAt,
    this.completedAt,
    required this.commissionPart,
    required this.floatPart,
  });

  final String id;
  final String kind;
  final String status;
  final String direction;
  final String asset;
  final String amount;
  final String fee;
  final String commission;
  final String superAgentCommission;
  final String? counterpartyAgentId;
  final String? customerUserId;
  final String? customerLabel;
  final String total;
  final String? codeExpiresAt;
  final int? attemptsLeft;
  final String? entryId;
  final String? failureCode;
  final String? failureMessage;
  final String createdAt;
  final String? completedAt;
  final String commissionPart;
  final String floatPart;

  factory SettlementRow.fromJson(Map<String, dynamic> j) => SettlementRow(
        id: j['id'] as String,
        kind: j['kind'] as String,
        status: j['status'] as String,
        direction: j['direction'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        fee: j['fee'] as String,
        commission: j['commission'] as String,
        superAgentCommission: j['superAgentCommission'] as String,
        counterpartyAgentId: j['counterpartyAgentId'] == null ? null : j['counterpartyAgentId'] as String,
        customerUserId: j['customerUserId'] == null ? null : j['customerUserId'] as String,
        customerLabel: j['customerLabel'] == null ? null : j['customerLabel'] as String,
        total: j['total'] as String,
        codeExpiresAt: j['codeExpiresAt'] == null ? null : j['codeExpiresAt'] as String,
        attemptsLeft: j['attemptsLeft'] == null ? null : (j['attemptsLeft'] as num).toInt(),
        entryId: j['entryId'] == null ? null : j['entryId'] as String,
        failureCode: j['failureCode'] == null ? null : j['failureCode'] as String,
        failureMessage: j['failureMessage'] == null ? null : j['failureMessage'] as String,
        createdAt: j['createdAt'] as String,
        completedAt: j['completedAt'] == null ? null : j['completedAt'] as String,
        commissionPart: j['commissionPart'] as String,
        floatPart: j['floatPart'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class SettlementReport {
  const SettlementReport({
    required this.agentId,
    required this.agentCode,
    required this.asset,
    required this.period,
    required this.activity,
    required this.commission,
    required this.settleable,
    required this.reconciliation,
    required this.settlements,
  });

  final String agentId;
  final String agentCode;
  final String asset;
  final SettlementPeriod period;
  final SettlementActivity activity;
  final SettlementCommission commission;
  final Settleable settleable;
  final Reconciliation reconciliation;
  final List<SettlementRow> settlements;

  factory SettlementReport.fromJson(Map<String, dynamic> j) => SettlementReport(
        agentId: j['agentId'] as String,
        agentCode: j['agentCode'] as String,
        asset: j['asset'] as String,
        period: SettlementPeriod.fromJson(j['period'] as Map<String, dynamic>),
        activity: SettlementActivity.fromJson(j['activity'] as Map<String, dynamic>),
        commission: SettlementCommission.fromJson(j['commission'] as Map<String, dynamic>),
        settleable: Settleable.fromJson(j['settleable'] as Map<String, dynamic>),
        reconciliation: Reconciliation.fromJson(j['reconciliation'] as Map<String, dynamic>),
        settlements: (j['settlements'] as List<dynamic>).map((e) => SettlementRow.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReportDay {
  const ReportDay({
    required this.day,
    required this.cashIn,
    required this.cashOut,
    required this.operations,
    required this.commission,
  });

  final String day;
  final String cashIn;
  final String cashOut;
  final int operations;
  final String commission;

  factory ReportDay.fromJson(Map<String, dynamic> j) => ReportDay(
        day: j['day'] as String,
        cashIn: j['cashIn'] as String,
        cashOut: j['cashOut'] as String,
        operations: (j['operations'] as num).toInt(),
        commission: j['commission'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReportTotals {
  const ReportTotals({
    required this.cashIn,
    required this.cashOut,
    required this.operations,
    required this.commission,
  });

  final String cashIn;
  final String cashOut;
  final int operations;
  final String commission;

  factory ReportTotals.fromJson(Map<String, dynamic> j) => ReportTotals(
        cashIn: j['cashIn'] as String,
        cashOut: j['cashOut'] as String,
        operations: (j['operations'] as num).toInt(),
        commission: j['commission'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class AgentReports {
  const AgentReports({
    required this.asset,
    required this.days,
    required this.series,
    required this.totals,
  });

  final String asset;
  final int days;
  final List<ReportDay> series;
  final ReportTotals totals;

  factory AgentReports.fromJson(Map<String, dynamic> j) => AgentReports(
        asset: j['asset'] as String,
        days: (j['days'] as num).toInt(),
        series: (j['series'] as List<dynamic>).map((e) => ReportDay.fromJson(e as Map<String, dynamic>)).toList(),
        totals: ReportTotals.fromJson(j['totals'] as Map<String, dynamic>),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class GrantCampaign {
  const GrantCampaign({
    required this.code,
    required this.name,
  });

  final String code;
  final String name;

  factory GrantCampaign.fromJson(Map<String, dynamic> j) => GrantCampaign(
        code: j['code'] as String,
        name: j['name'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RewardGrant {
  const RewardGrant({
    required this.id,
    required this.kind,
    required this.campaign,
    required this.status,
    required this.asset,
    required this.amount,
    this.basis,
    required this.description,
    required this.createdAt,
  });

  final String id;
  final String kind;
  final GrantCampaign campaign;
  final String status;
  final String asset;
  final String amount;
  final String? basis;
  final String description;
  final String createdAt;

  factory RewardGrant.fromJson(Map<String, dynamic> j) => RewardGrant(
        id: j['id'] as String,
        kind: j['kind'] as String,
        campaign: GrantCampaign.fromJson(j['campaign'] as Map<String, dynamic>),
        status: j['status'] as String,
        asset: j['asset'] as String,
        amount: j['amount'] as String,
        basis: j['basis'] == null ? null : j['basis'] as String,
        description: j['description'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class PointsEntry {
  const PointsEntry({
    required this.id,
    required this.kind,
    required this.points,
    required this.value,
    required this.status,
    required this.description,
    required this.createdAt,
  });

  final String id;
  final String kind;
  final int points;
  final String value;
  final String status;
  final String description;
  final String createdAt;

  factory PointsEntry.fromJson(Map<String, dynamic> j) => PointsEntry(
        id: j['id'] as String,
        kind: j['kind'] as String,
        points: (j['points'] as num).toInt(),
        value: j['value'] as String,
        status: j['status'] as String,
        description: j['description'] as String,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class CampaignCard {
  const CampaignCard({
    required this.code,
    required this.name,
    this.description,
    required this.kind,
    this.trigger,
    this.category,
    this.percent,
    this.maxPerGrant,
    this.endsAt,
  });

  final String code;
  final String name;
  final String? description;
  final String kind;
  final String? trigger;
  final String? category;
  final int? percent;
  final String? maxPerGrant;
  final String? endsAt;

  factory CampaignCard.fromJson(Map<String, dynamic> j) => CampaignCard(
        code: j['code'] as String,
        name: j['name'] as String,
        description: j['description'] == null ? null : j['description'] as String,
        kind: j['kind'] as String,
        trigger: j['trigger'] == null ? null : j['trigger'] as String,
        category: j['category'] == null ? null : j['category'] as String,
        percent: j['percent'] == null ? null : (j['percent'] as num).toInt(),
        maxPerGrant: j['maxPerGrant'] == null ? null : j['maxPerGrant'] as String,
        endsAt: j['endsAt'] == null ? null : j['endsAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class HubPoints {
  const HubPoints({
    required this.balance,
    required this.value,
    required this.earned,
    required this.redeemed,
    required this.minRedeem,
    required this.redeemable,
    required this.rule,
  });

  final int balance;
  final String value;
  final int earned;
  final int redeemed;
  final int minRedeem;
  final bool redeemable;
  final String rule;

  factory HubPoints.fromJson(Map<String, dynamic> j) => HubPoints(
        balance: (j['balance'] as num).toInt(),
        value: j['value'] as String,
        earned: (j['earned'] as num).toInt(),
        redeemed: (j['redeemed'] as num).toInt(),
        minRedeem: (j['minRedeem'] as num).toInt(),
        redeemable: j['redeemable'] as bool,
        rule: j['rule'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class HubEarned {
  const HubEarned({
    required this.cashback,
    required this.referrals,
    required this.promo,
    required this.missions,
    required this.total,
  });

  final String cashback;
  final String referrals;
  final String promo;
  final String missions;
  final String total;

  factory HubEarned.fromJson(Map<String, dynamic> j) => HubEarned(
        cashback: j['cashback'] as String,
        referrals: j['referrals'] as String,
        promo: j['promo'] as String,
        missions: j['missions'] as String,
        total: j['total'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RewardsHub {
  const RewardsHub({
    required this.asset,
    required this.campaigns,
    required this.points,
    required this.earned,
    required this.recent,
  });

  final String asset;
  final List<CampaignCard> campaigns;
  final HubPoints points;
  final HubEarned earned;
  final List<RewardGrant> recent;

  factory RewardsHub.fromJson(Map<String, dynamic> j) => RewardsHub(
        asset: j['asset'] as String,
        campaigns: (j['campaigns'] as List<dynamic>).map((e) => CampaignCard.fromJson(e as Map<String, dynamic>)).toList(),
        points: HubPoints.fromJson(j['points'] as Map<String, dynamic>),
        earned: HubEarned.fromJson(j['earned'] as Map<String, dynamic>),
        recent: (j['recent'] as List<dynamic>).map((e) => RewardGrant.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RewardDay {
  const RewardDay({
    required this.day,
    required this.cashback,
    required this.referrals,
    required this.promo,
    required this.missions,
    required this.total,
    required this.points,
  });

  final String day;
  final String cashback;
  final String referrals;
  final String promo;
  final String missions;
  final String total;
  final int points;

  factory RewardDay.fromJson(Map<String, dynamic> j) => RewardDay(
        day: j['day'] as String,
        cashback: j['cashback'] as String,
        referrals: j['referrals'] as String,
        promo: j['promo'] as String,
        missions: j['missions'] as String,
        total: j['total'] as String,
        points: (j['points'] as num).toInt(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RewardTotals {
  const RewardTotals({
    required this.earned,
    required this.points,
  });

  final String earned;
  final int points;

  factory RewardTotals.fromJson(Map<String, dynamic> j) => RewardTotals(
        earned: j['earned'] as String,
        points: (j['points'] as num).toInt(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class RewardsSeries {
  const RewardsSeries({
    required this.asset,
    required this.days,
    required this.series,
    required this.totals,
  });

  final String asset;
  final int days;
  final List<RewardDay> series;
  final RewardTotals totals;

  factory RewardsSeries.fromJson(Map<String, dynamic> j) => RewardsSeries(
        asset: j['asset'] as String,
        days: (j['days'] as num).toInt(),
        series: (j['series'] as List<dynamic>).map((e) => RewardDay.fromJson(e as Map<String, dynamic>)).toList(),
        totals: RewardTotals.fromJson(j['totals'] as Map<String, dynamic>),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class MissionReward {
  const MissionReward({
    required this.kind,
    this.points,
    this.amount,
  });

  final String kind;
  final int? points;
  final String? amount;

  factory MissionReward.fromJson(Map<String, dynamic> j) => MissionReward(
        kind: j['kind'] as String,
        points: j['points'] == null ? null : (j['points'] as num).toInt(),
        amount: j['amount'] == null ? null : j['amount'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Mission {
  const Mission({
    required this.code,
    required this.title,
    required this.description,
    required this.metric,
    required this.period,
    required this.periodKey,
    required this.target,
    required this.progress,
    required this.complete,
    required this.claimed,
    required this.claimable,
    required this.reward,
    required this.streak,
    this.resetsAt,
  });

  final String code;
  final String title;
  final String description;
  final String metric;
  final String period;
  final String periodKey;
  final int target;
  final int progress;
  final bool complete;
  final bool claimed;
  final bool claimable;
  final MissionReward reward;
  final int streak;
  final String? resetsAt;

  factory Mission.fromJson(Map<String, dynamic> j) => Mission(
        code: j['code'] as String,
        title: j['title'] as String,
        description: j['description'] as String,
        metric: j['metric'] as String,
        period: j['period'] as String,
        periodKey: j['periodKey'] as String,
        target: (j['target'] as num).toInt(),
        progress: (j['progress'] as num).toInt(),
        complete: j['complete'] as bool,
        claimed: j['claimed'] as bool,
        claimable: j['claimable'] as bool,
        reward: MissionReward.fromJson(j['reward'] as Map<String, dynamic>),
        streak: (j['streak'] as num).toInt(),
        resetsAt: j['resetsAt'] == null ? null : j['resetsAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReferralTier {
  const ReferralTier({
    required this.from,
    this.to,
    required this.amount,
  });

  final int from;
  final int? to;
  final String amount;

  factory ReferralTier.fromJson(Map<String, dynamic> j) => ReferralTier(
        from: (j['from'] as num).toInt(),
        to: j['to'] == null ? null : (j['to'] as num).toInt(),
        amount: j['amount'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReferralFriend {
  const ReferralFriend({
    required this.id,
    required this.name,
    required this.status,
    required this.joinedAt,
    this.qualifiedAt,
  });

  final String id;
  final String name;
  final String status;
  final String joinedAt;
  final String? qualifiedAt;

  factory ReferralFriend.fromJson(Map<String, dynamic> j) => ReferralFriend(
        id: j['id'] as String,
        name: j['name'] as String,
        status: j['status'] as String,
        joinedAt: j['joinedAt'] as String,
        qualifiedAt: j['qualifiedAt'] == null ? null : j['qualifiedAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReferredBy {
  const ReferredBy({
    required this.status,
    required this.code,
  });

  final String status;
  final String code;

  factory ReferredBy.fromJson(Map<String, dynamic> j) => ReferredBy(
        status: j['status'] as String,
        code: j['code'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ReferralOverview {
  const ReferralOverview({
    required this.code,
    required this.link,
    required this.asset,
    required this.tiers,
    required this.rewardedCount,
    required this.pendingCount,
    required this.nextReward,
    required this.friendReward,
    required this.qualifyingPayment,
    required this.earned,
    required this.invited,
    this.referredBy,
  });

  final String code;
  final String link;
  final String asset;
  final List<ReferralTier> tiers;
  final int rewardedCount;
  final int pendingCount;
  final String nextReward;
  final String friendReward;
  final String qualifyingPayment;
  final String earned;
  final List<ReferralFriend> invited;
  final ReferredBy? referredBy;

  factory ReferralOverview.fromJson(Map<String, dynamic> j) => ReferralOverview(
        code: j['code'] as String,
        link: j['link'] as String,
        asset: j['asset'] as String,
        tiers: (j['tiers'] as List<dynamic>).map((e) => ReferralTier.fromJson(e as Map<String, dynamic>)).toList(),
        rewardedCount: (j['rewardedCount'] as num).toInt(),
        pendingCount: (j['pendingCount'] as num).toInt(),
        nextReward: j['nextReward'] as String,
        friendReward: j['friendReward'] as String,
        qualifyingPayment: j['qualifyingPayment'] as String,
        earned: j['earned'] as String,
        invited: (j['invited'] as List<dynamic>).map((e) => ReferralFriend.fromJson(e as Map<String, dynamic>)).toList(),
        referredBy: j['referredBy'] == null ? null : ReferredBy.fromJson(j['referredBy'] as Map<String, dynamic>),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class StatementDoc {
  const StatementDoc({
    required this.id,
    required this.kind,
    required this.asset,
    required this.period,
    required this.periodStart,
    required this.periodEnd,
    required this.opening,
    required this.closing,
    required this.moneyIn,
    required this.moneyOut,
    required this.lines,
    this.purpose,
    this.addressee,
    this.verificationCode,
    required this.fileName,
    required this.size,
    required this.createdAt,
    required this.downloadPath,
  });

  final String id;
  final String kind;
  final String asset;
  final String period;
  final String periodStart;
  final String periodEnd;
  final String opening;
  final String closing;
  final String moneyIn;
  final String moneyOut;
  final int lines;
  final String? purpose;
  final String? addressee;
  final String? verificationCode;
  final String fileName;
  final int size;
  final String createdAt;
  final String downloadPath;

  factory StatementDoc.fromJson(Map<String, dynamic> j) => StatementDoc(
        id: j['id'] as String,
        kind: j['kind'] as String,
        asset: j['asset'] as String,
        period: j['period'] as String,
        periodStart: j['periodStart'] as String,
        periodEnd: j['periodEnd'] as String,
        opening: j['opening'] as String,
        closing: j['closing'] as String,
        moneyIn: j['moneyIn'] as String,
        moneyOut: j['moneyOut'] as String,
        lines: (j['lines'] as num).toInt(),
        purpose: j['purpose'] == null ? null : j['purpose'] as String,
        addressee: j['addressee'] == null ? null : j['addressee'] as String,
        verificationCode: j['verificationCode'] == null ? null : j['verificationCode'] as String,
        fileName: j['fileName'] as String,
        size: (j['size'] as num).toInt(),
        createdAt: j['createdAt'] as String,
        downloadPath: j['downloadPath'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class TaxYear {
  const TaxYear({
    required this.year,
    required this.period,
    required this.label,
  });

  final int year;
  final String period;
  final String label;

  factory TaxYear.fromJson(Map<String, dynamic> j) => TaxYear(
        year: (j['year'] as num).toInt(),
        period: j['period'] as String,
        label: j['label'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class GrowthListMeta {
  const GrowthListMeta({
    this.nextCursor,
    required this.hasMore,
  });

  final String? nextCursor;
  final bool hasMore;

  factory GrowthListMeta.fromJson(Map<String, dynamic> j) => GrowthListMeta(
        nextCursor: j['nextCursor'] == null ? null : j['nextCursor'] as String,
        hasMore: j['hasMore'] as bool,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class StatementList {
  const StatementList({
    required this.data,
    required this.meta,
    required this.months,
    required this.taxYears,
  });

  final List<StatementDoc> data;
  final GrowthListMeta meta;
  final List<String> months;
  final List<TaxYear> taxYears;

  factory StatementList.fromJson(Map<String, dynamic> j) => StatementList(
        data: (j['data'] as List<dynamic>).map((e) => StatementDoc.fromJson(e as Map<String, dynamic>)).toList(),
        meta: GrowthListMeta.fromJson(j['meta'] as Map<String, dynamic>),
        months: (j['months'] as List<dynamic>).map((e) => e as String).toList(),
        taxYears: (j['taxYears'] as List<dynamic>).map((e) => TaxYear.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Installment {
  const Installment({
    required this.seq,
    required this.dueAt,
    required this.principal,
    required this.charge,
    required this.lateFee,
    required this.amount,
    required this.status,
    required this.paidLate,
    this.paidAt,
  });

  final int seq;
  final String dueAt;
  final String principal;
  final String charge;
  final String lateFee;
  final String amount;
  final String status;
  final bool paidLate;
  final String? paidAt;

  factory Installment.fromJson(Map<String, dynamic> j) => Installment(
        seq: (j['seq'] as num).toInt(),
        dueAt: j['dueAt'] as String,
        principal: j['principal'] as String,
        charge: j['charge'] as String,
        lateFee: j['lateFee'] as String,
        amount: j['amount'] as String,
        status: j['status'] as String,
        paidLate: j['paidLate'] as bool,
        paidAt: j['paidAt'] == null ? null : j['paidAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class NextInstallment {
  const NextInstallment({
    required this.seq,
    required this.dueAt,
    required this.amount,
    required this.overdue,
  });

  final int seq;
  final String dueAt;
  final String amount;
  final bool overdue;

  factory NextInstallment.fromJson(Map<String, dynamic> j) => NextInstallment(
        seq: (j['seq'] as num).toInt(),
        dueAt: j['dueAt'] as String,
        amount: j['amount'] as String,
        overdue: j['overdue'] as bool,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Repayment {
  const Repayment({
    required this.id,
    required this.amount,
    required this.status,
    required this.afterWriteOff,
    required this.createdAt,
  });

  final String id;
  final String amount;
  final String status;
  final bool afterWriteOff;
  final String createdAt;

  factory Repayment.fromJson(Map<String, dynamic> j) => Repayment(
        id: j['id'] as String,
        amount: j['amount'] as String,
        status: j['status'] as String,
        afterWriteOff: j['afterWriteOff'] as bool,
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Loan {
  const Loan({
    required this.id,
    required this.status,
    required this.asset,
    required this.principal,
    required this.charge,
    required this.total,
    required this.outstanding,
    required this.principalDue,
    required this.chargeDue,
    required this.lateFeeDue,
    required this.writtenOff,
    this.score,
    this.band,
    this.disbursedAt,
    required this.dueAt,
    required this.defaultAt,
    this.closedAt,
    this.defaultedAt,
    required this.dayLengthSeconds,
    required this.installments,
    this.nextInstallment,
    required this.repayments,
    required this.createdAt,
  });

  final String id;
  final String status;
  final String asset;
  final String principal;
  final String charge;
  final String total;
  final String outstanding;
  final String principalDue;
  final String chargeDue;
  final String lateFeeDue;
  final String writtenOff;
  final int? score;
  final String? band;
  final String? disbursedAt;
  final String dueAt;
  final String defaultAt;
  final String? closedAt;
  final String? defaultedAt;
  final int dayLengthSeconds;
  final List<Installment> installments;
  final NextInstallment? nextInstallment;
  final List<Repayment> repayments;
  final String createdAt;

  factory Loan.fromJson(Map<String, dynamic> j) => Loan(
        id: j['id'] as String,
        status: j['status'] as String,
        asset: j['asset'] as String,
        principal: j['principal'] as String,
        charge: j['charge'] as String,
        total: j['total'] as String,
        outstanding: j['outstanding'] as String,
        principalDue: j['principalDue'] as String,
        chargeDue: j['chargeDue'] as String,
        lateFeeDue: j['lateFeeDue'] as String,
        writtenOff: j['writtenOff'] as String,
        score: j['score'] == null ? null : (j['score'] as num).toInt(),
        band: j['band'] == null ? null : j['band'] as String,
        disbursedAt: j['disbursedAt'] == null ? null : j['disbursedAt'] as String,
        dueAt: j['dueAt'] as String,
        defaultAt: j['defaultAt'] as String,
        closedAt: j['closedAt'] == null ? null : j['closedAt'] as String,
        defaultedAt: j['defaultedAt'] == null ? null : j['defaultedAt'] as String,
        dayLengthSeconds: (j['dayLengthSeconds'] as num).toInt(),
        installments: (j['installments'] as List<dynamic>).map((e) => Installment.fromJson(e as Map<String, dynamic>)).toList(),
        nextInstallment: j['nextInstallment'] == null ? null : NextInstallment.fromJson(j['nextInstallment'] as Map<String, dynamic>),
        repayments: (j['repayments'] as List<dynamic>).map((e) => Repayment.fromJson(e as Map<String, dynamic>)).toList(),
        createdAt: j['createdAt'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ScoreFactor {
  const ScoreFactor({
    required this.key,
    required this.points,
    required this.detail,
  });

  final String key;
  final int points;
  final String detail;

  factory ScoreFactor.fromJson(Map<String, dynamic> j) => ScoreFactor(
        key: j['key'] as String,
        points: (j['points'] as num).toInt(),
        detail: j['detail'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class ExampleInstallment {
  const ExampleInstallment({
    required this.seq,
    required this.dueAt,
    required this.amount,
  });

  final int seq;
  final String dueAt;
  final String amount;

  factory ExampleInstallment.fromJson(Map<String, dynamic> j) => ExampleInstallment(
        seq: (j['seq'] as num).toInt(),
        dueAt: j['dueAt'] as String,
        amount: j['amount'] as String,
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class LoanExample {
  const LoanExample({
    required this.principal,
    required this.charge,
    required this.total,
    required this.dueAt,
    required this.installments,
  });

  final String principal;
  final String charge;
  final String total;
  final String dueAt;
  final List<ExampleInstallment> installments;

  factory LoanExample.fromJson(Map<String, dynamic> j) => LoanExample(
        principal: j['principal'] as String,
        charge: j['charge'] as String,
        total: j['total'] as String,
        dueAt: j['dueAt'] as String,
        installments: (j['installments'] as List<dynamic>).map((e) => ExampleInstallment.fromJson(e as Map<String, dynamic>)).toList(),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class LoanOffer {
  const LoanOffer({
    required this.asset,
    required this.min,
    required this.max,
    required this.chargePercent,
    required this.termDays,
    required this.installments,
    required this.lateFee,
    required this.defaultAfterDays,
    required this.dayLengthSeconds,
    required this.accelerated,
    this.example,
  });

  final String asset;
  final String min;
  final String max;
  final int chargePercent;
  final int termDays;
  final int installments;
  final String lateFee;
  final int defaultAfterDays;
  final int dayLengthSeconds;
  final bool accelerated;
  final LoanExample? example;

  factory LoanOffer.fromJson(Map<String, dynamic> j) => LoanOffer(
        asset: j['asset'] as String,
        min: j['min'] as String,
        max: j['max'] as String,
        chargePercent: (j['chargePercent'] as num).toInt(),
        termDays: (j['termDays'] as num).toInt(),
        installments: (j['installments'] as num).toInt(),
        lateFee: j['lateFee'] as String,
        defaultAfterDays: (j['defaultAfterDays'] as num).toInt(),
        dayLengthSeconds: (j['dayLengthSeconds'] as num).toInt(),
        accelerated: j['accelerated'] as bool,
        example: j['example'] == null ? null : LoanExample.fromJson(j['example'] as Map<String, dynamic>),
      );
}

/// Generated from the engagement service. Do not edit — see
/// `scripts/gen-dart-models.mjs`.
class Eligibility {
  const Eligibility({
    required this.eligible,
    required this.reasons,
    required this.score,
    required this.band,
    required this.limit,
    required this.factors,
    required this.version,
    required this.offer,
    this.openLoan,
  });

  final bool eligible;
  final List<String> reasons;
  final int score;
  final String band;
  final String limit;
  final List<ScoreFactor> factors;
  final String version;
  final LoanOffer offer;
  final Loan? openLoan;

  factory Eligibility.fromJson(Map<String, dynamic> j) => Eligibility(
        eligible: j['eligible'] as bool,
        reasons: (j['reasons'] as List<dynamic>).map((e) => e as String).toList(),
        score: (j['score'] as num).toInt(),
        band: j['band'] as String,
        limit: j['limit'] as String,
        factors: (j['factors'] as List<dynamic>).map((e) => ScoreFactor.fromJson(e as Map<String, dynamic>)).toList(),
        version: j['version'] as String,
        offer: LoanOffer.fromJson(j['offer'] as Map<String, dynamic>),
        openLoan: j['openLoan'] == null ? null : Loan.fromJson(j['openLoan'] as Map<String, dynamic>),
      );
}

