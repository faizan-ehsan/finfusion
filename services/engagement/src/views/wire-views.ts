import type { AgentReportsService } from '../agents/agent-reports.service.js';
import type { AgentsService } from '../agents/agents.service.js';
import type { CashService } from '../agents/cash.service.js';
import type { AgentTxView, AgentView } from '../agents/views.js';
import type { LoansService, LoanView } from '../loans/loans.service.js';
import type { ProgramsService } from '../rewards/programs.service.js';
import type { GrantView, PointsView, RewardsService } from '../rewards/rewards.service.js';
import type { StatementsService, StatementView } from '../statements/statements.service.js';

/*
 * The engagement service's responses as the mobile app reads them (P7.7).
 *
 * `scripts/gen-dart-models.mjs` turns these into
 * `apps/mobile/lib/core/growth_models.dart`. It reads plain interfaces — flat
 * fields, string-literal unions, `| null`, arrays of named types — so the
 * service's own view types (which say `AgentRow['status']` and nest object
 * literals) are restated here in that plain form, every nested object a named
 * interface.
 *
 * Restating a shape is how the P3.9 contract breaks happened, so each one is
 * held to the function that produces it: `Same<A, B>` is `true` only when A
 * and B are assignable both ways, and every assertion at the bottom of this
 * file fails to compile the moment a service changes a field the mobile app
 * reads. The Dart is generated from a contract `tsc` enforces, not from a
 * description of one — the move P5.9 made for cards and P6.11 for the
 * merchant suite.
 */

export type AgentStatus = 'invited' | 'draft' | 'pending' | 'approved' | 'rejected' | 'suspended';
export type AgentKind = 'agent' | 'super_agent';

// --- Agents ----------------------------------------------------------------------------

export interface AgentParentWire {
  id: string;
  agentCode: string;
  businessName: string | null;
}

export interface AgentBalancesWire {
  asset: 'PKR';
  float: string;
  commission: string;
  lowFloat: boolean;
}

export interface AgentDocumentWire {
  id: string;
  kind: 'cnic_front' | 'cnic_back' | 'shop_photo';
  fileName: string;
  contentType: string;
  size: number;
  uploadedAt: string;
}

export interface AgentWire {
  id: string;
  agentCode: string;
  qrPayload: string;
  status: AgentStatus;
  requestedKind: AgentKind;
  kind: AgentKind | null;
  ownerUserId: string;
  businessName: string | null;
  shopAddress: string | null;
  city: string | null;
  phone: string | null;
  parent: AgentParentWire | null;
  invited: boolean;
  documents: AgentDocumentWire[];
  agreementAcceptedAt: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  subAgentCount: number;
  balances: AgentBalancesWire | null;
  createdAt: string;
}

export interface AgentMeWire {
  agent: AgentWire | null;
  eligible: boolean;
  tier: string;
}

export interface AgentTxWire {
  id: string;
  kind: 'float_topup' | 'float_distribute' | 'float_recall' | 'cash_in' | 'cash_out' | 'settlement';
  status: 'pending' | 'awaiting_otp' | 'posted' | 'failed' | 'expired' | 'canceled';
  direction: 'in' | 'out';
  asset: 'PKR';
  amount: string;
  fee: string;
  commission: string;
  superAgentCommission: string;
  counterpartyAgentId: string | null;
  customerUserId: string | null;
  customerLabel: string | null;
  total: string;
  codeExpiresAt: string | null;
  attemptsLeft: number | null;
  entryId: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** A cash operation just started or re-sent: whether the code reached the customer. */
export interface CashOpWire extends AgentTxWire {
  codeSent?: boolean;
}

export interface CustomerLookupWire {
  customerLabel: string;
  eligible: boolean;
  reason: string | null;
}

export interface CountAmountWire {
  count: number;
  amount: string;
}

export interface DashboardTodayWire {
  cashIn: CountAmountWire;
  cashOut: CountAmountWire;
  commission: string;
}

export interface DashboardAlertWire {
  kind: string;
  message: string;
}

export interface AgentDashboardWire {
  agentCode: string;
  status: AgentStatus;
  asset: 'PKR';
  float: string;
  commission: string;
  lowFloat: boolean;
  today: DashboardTodayWire;
  alerts: DashboardAlertWire[];
  recent: AgentTxWire[];
}

export interface ServedByWire {
  agentId: string;
  agentCode: string;
  businessName: string | null;
}

export interface CommissionWire {
  id: string;
  kind: 'cash_in' | 'cash_out';
  source: 'own' | 'network';
  earned: string;
  amount: string;
  fee: string;
  servedBy: ServedByWire | null;
  createdAt: string;
}

export interface CommissionBreakdownWire {
  cashIn: string;
  cashOut: string;
  network: string;
}

export interface CommissionSummaryWire {
  asset: 'PKR';
  allTime: string;
  breakdown: CommissionBreakdownWire;
  last7Days: string;
  projected30Days: string;
}

export interface AgentCustomerWire {
  customerUserId: string;
  customerLabel: string;
  cashIns: number;
  cashOuts: number;
  cashedIn: string;
  cashedOut: string;
  lastServedAt: string;
}

export interface SettlementPeriodWire {
  from: string;
  to: string | null;
  lastSettlementAt: string | null;
}

export interface CashOutActivityWire {
  count: number;
  amount: string;
  fees: string;
}

export interface SettlementActivityWire {
  cashIn: CountAmountWire;
  cashOut: CashOutActivityWire;
  floatTopUps: string;
  floatReceived: string;
  floatGiven: string;
}

export interface SettlementCommissionWire {
  own: string;
  network: string;
  total: string;
}

export interface SettleableWire {
  commission: string;
  float: string;
}

export interface ReconLineWire {
  ledger: string;
  expected: string;
  difference: string;
}

export interface ReconciliationWire {
  float: ReconLineWire;
  commission: ReconLineWire;
  inFlight: number;
  matches: boolean;
}

export interface SettlementRowWire extends AgentTxWire {
  commissionPart: string;
  floatPart: string;
}

export interface SettlementReportWire {
  agentId: string;
  agentCode: string;
  asset: 'PKR';
  period: SettlementPeriodWire;
  activity: SettlementActivityWire;
  commission: SettlementCommissionWire;
  settleable: SettleableWire;
  reconciliation: ReconciliationWire;
  settlements: SettlementRowWire[];
}

export interface ReportDayWire {
  day: string;
  cashIn: string;
  cashOut: string;
  operations: number;
  commission: string;
}

export interface ReportTotalsWire {
  cashIn: string;
  cashOut: string;
  operations: number;
  commission: string;
}

export interface AgentReportsWire {
  asset: 'PKR';
  days: number;
  series: ReportDayWire[];
  totals: ReportTotalsWire;
}

// --- Rewards, missions, referrals --------------------------------------------------------

export interface GrantCampaignWire {
  code: string;
  name: string;
}

export interface GrantWire {
  id: string;
  kind: 'cashback' | 'referral_inviter' | 'referral_invitee' | 'promo' | 'mission';
  campaign: GrantCampaignWire;
  status: 'pending' | 'posted' | 'failed';
  asset: 'PKR';
  amount: string;
  basis: string | null;
  description: string;
  createdAt: string;
}

export interface PointsEntryWire {
  id: string;
  kind: 'earn' | 'redeem';
  points: number;
  value: string;
  status: 'pending' | 'posted' | 'failed';
  description: string;
  createdAt: string;
}

export interface CampaignCardWire {
  code: string;
  name: string;
  description: string | null;
  kind: 'cashback' | 'referral' | 'mission' | 'promo';
  trigger: 'bill_paid' | 'topup' | 'merchant_payment' | null;
  category: string | null;
  percent: number | null;
  maxPerGrant: string | null;
  endsAt: string | null;
}

export interface HubPointsWire {
  balance: number;
  value: string;
  earned: number;
  redeemed: number;
  minRedeem: number;
  redeemable: boolean;
  rule: string;
}

export interface HubEarnedWire {
  cashback: string;
  referrals: string;
  promo: string;
  missions: string;
  total: string;
}

export interface RewardsHubWire {
  asset: 'PKR';
  campaigns: CampaignCardWire[];
  points: HubPointsWire;
  earned: HubEarnedWire;
  recent: GrantWire[];
}

export interface MissionRewardWire {
  kind: 'points' | 'cash';
  points: number | null;
  amount: string | null;
}

export interface MissionWire {
  code: string;
  title: string;
  description: string;
  metric: 'bill' | 'topup' | 'merchant' | 'p2p' | 'cash_in';
  period: 'once' | 'week';
  periodKey: string;
  target: number;
  progress: number;
  complete: boolean;
  claimed: boolean;
  claimable: boolean;
  reward: MissionRewardWire;
  streak: number;
  resetsAt: string | null;
}

export interface ReferralTierWire {
  from: number;
  to: number | null;
  amount: string;
}

export interface ReferralFriendWire {
  id: string;
  name: string;
  status: 'pending' | 'rewarded';
  joinedAt: string;
  qualifiedAt: string | null;
}

export interface ReferredByWire {
  status: 'pending' | 'rewarded';
  code: string;
}

export interface ReferralOverviewWire {
  code: string;
  link: string;
  asset: 'PKR';
  tiers: ReferralTierWire[];
  rewardedCount: number;
  pendingCount: number;
  nextReward: string;
  friendReward: string;
  qualifyingPayment: string;
  earned: string;
  invited: ReferralFriendWire[];
  referredBy: ReferredByWire | null;
}

// --- Statements -----------------------------------------------------------------------------

export interface StatementWire {
  id: string;
  kind: 'monthly' | 'tax_summary' | 'proof_of_funds';
  asset: string;
  period: string;
  periodStart: string;
  periodEnd: string;
  opening: string;
  closing: string;
  moneyIn: string;
  moneyOut: string;
  lines: number;
  purpose: string | null;
  addressee: string | null;
  verificationCode: string | null;
  fileName: string;
  size: number;
  createdAt: string;
  downloadPath: string;
}

export interface TaxYearWire {
  year: number;
  period: string;
  label: string;
}

/** Doc 12 §4's list `meta`. */
export interface ListMetaWire {
  nextCursor: string | null;
  hasMore: boolean;
}

export interface StatementListWire {
  data: StatementWire[];
  meta: ListMetaWire;
  months: string[];
  taxYears: TaxYearWire[];
}

// --- Loans ----------------------------------------------------------------------------------

export interface InstallmentWire {
  seq: number;
  dueAt: string;
  principal: string;
  charge: string;
  lateFee: string;
  amount: string;
  status: 'due' | 'overdue' | 'paid' | 'written_off';
  paidLate: boolean;
  paidAt: string | null;
}

export interface NextInstallmentWire {
  seq: number;
  dueAt: string;
  amount: string;
  overdue: boolean;
}

export interface RepaymentWire {
  id: string;
  amount: string;
  status: 'pending' | 'posted' | 'failed';
  afterWriteOff: boolean;
  createdAt: string;
}

export interface LoanWire {
  id: string;
  status: 'pending' | 'active' | 'overdue' | 'repaid' | 'defaulted' | 'recovered' | 'failed';
  asset: 'PKR';
  principal: string;
  charge: string;
  total: string;
  outstanding: string;
  principalDue: string;
  chargeDue: string;
  lateFeeDue: string;
  writtenOff: string;
  score: number | null;
  band: string | null;
  disbursedAt: string | null;
  dueAt: string;
  defaultAt: string;
  closedAt: string | null;
  defaultedAt: string | null;
  dayLengthSeconds: number;
  installments: InstallmentWire[];
  nextInstallment: NextInstallmentWire | null;
  repayments: RepaymentWire[];
  createdAt: string;
}

export interface ScoreFactorWire {
  key: string;
  points: number;
  detail: string;
}

export interface ExampleInstallmentWire {
  seq: number;
  dueAt: string;
  amount: string;
}

export interface LoanExampleWire {
  principal: string;
  charge: string;
  total: string;
  dueAt: string;
  installments: ExampleInstallmentWire[];
}

export interface LoanOfferWire {
  asset: 'PKR';
  min: string;
  max: string;
  chargePercent: number;
  termDays: number;
  installments: number;
  lateFee: string;
  defaultAfterDays: number;
  dayLengthSeconds: number;
  accelerated: boolean;
  example: LoanExampleWire | null;
}

export interface EligibilityWire {
  eligible: boolean;
  reasons: string[];
  score: number;
  band: 'ineligible' | 'A' | 'B' | 'C' | 'D' | 'E';
  limit: string;
  factors: ScoreFactorWire[];
  version: 'v0-rules';
  offer: LoanOfferWire;
  openLoan: LoanWire | null;
}

// --- The rewards chart (audit) --------------------------------------------------------------

export interface RewardDayWire {
  day: string;
  cashback: string;
  referrals: string;
  promo: string;
  missions: string;
  total: string;
  points: number;
}

export interface RewardTotalsWire {
  earned: string;
  points: number;
}

export interface RewardsSeriesWire {
  asset: 'PKR';
  days: number;
  series: RewardDayWire[];
  totals: RewardTotalsWire;
}

// --- Held to the services ----------------------------------------------------------------------

/** `true` only when A and B are assignable both ways. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Result<F> = F extends (...args: never[]) => Promise<infer R> ? R : never;
type Rows<P> = P extends { data: Array<infer R> } ? R : never;

export const wireChecks: Record<string, true> = {
  agent: true satisfies Same<AgentView, AgentWire>,
  me: true satisfies Same<Result<AgentsService['me']>, AgentMeWire>,
  agentTx: true satisfies Same<AgentTxView, AgentTxWire>,
  cashOp: true satisfies Same<Result<CashService['start']>, CashOpWire>,
  lookup: true satisfies Same<Result<CashService['lookup']>, CustomerLookupWire>,
  dashboard: true satisfies Same<Result<AgentReportsService['dashboard']>, AgentDashboardWire>,
  commission: true satisfies Same<Rows<Result<AgentReportsService['commissions']>>, CommissionWire>,
  commissionSummary: true satisfies Same<Result<AgentReportsService['commissions']>['summary'], CommissionSummaryWire>,
  customer: true satisfies Same<Rows<Result<AgentReportsService['customers']>>, AgentCustomerWire>,
  settlement: true satisfies Same<Result<AgentReportsService['settlement']>, SettlementReportWire>,
  reports: true satisfies Same<Result<AgentReportsService['reports']>, AgentReportsWire>,
  grant: true satisfies Same<GrantView, GrantWire>,
  points: true satisfies Same<PointsView, PointsEntryWire>,
  hub: true satisfies Same<Result<RewardsService['hub']>, RewardsHubWire>,
  rewardsSeries: true satisfies Same<Result<RewardsService['series']>, RewardsSeriesWire>,
  mission: true satisfies Same<Rows<Result<ProgramsService['missions']>>, MissionWire>,
  referrals: true satisfies Same<Result<ProgramsService['overview']>, ReferralOverviewWire>,
  statement: true satisfies Same<StatementView, StatementWire>,
  statements: true satisfies Same<Result<StatementsService['list']>, StatementListWire>,
  loan: true satisfies Same<LoanView, LoanWire>,
  eligibility: true satisfies Same<Result<LoansService['eligibility']>, EligibilityWire>,
};
