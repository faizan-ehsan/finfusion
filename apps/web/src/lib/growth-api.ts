'use client';

import { api, fetchDocument } from '@/lib/api';

/**
 * The engagement service (M07) as the web app calls it: the agent portal
 * (`/a`), the growth pages (rewards, missions, referrals, promo, statements,
 * nano-loans) and the platform's oversight (`/admin/agents|campaigns|rewards|loans`).
 *
 * Types mirror the service's views (`services/engagement/src/**`); amounts are
 * PKR major-unit strings with two decimals, never numbers (ADR-006).
 */

export interface Page<T> {
  data: T[];
  meta: { nextCursor: string | null; hasMore: boolean };
}

/** A fresh `Idempotency-Key` for one money-moving request (doc 12 §2). */
export function idem(prefix: string): Record<string, string> {
  const rnd =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { 'idempotency-key': `${prefix}-${rnd}` };
}

// --- Agents ------------------------------------------------------------------------------------

export type AgentStatus = 'invited' | 'draft' | 'pending' | 'approved' | 'rejected' | 'suspended';
export type AgentKind = 'agent' | 'super_agent';

export interface AgentView {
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
  parent: { id: string; agentCode: string; businessName: string | null } | null;
  invited: boolean;
  documents: Array<{
    id: string;
    kind: 'cnic_front' | 'cnic_back' | 'shop_photo';
    fileName: string;
    contentType: string;
    size: number;
    uploadedAt: string;
  }>;
  agreementAcceptedAt: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  subAgentCount: number;
  balances: { asset: 'PKR'; float: string; commission: string; lowFloat: boolean } | null;
  createdAt: string;
}

export type AgentTxKind =
  'float_topup' | 'float_distribute' | 'float_recall' | 'cash_in' | 'cash_out' | 'settlement';
export type AgentTxStatus =
  'pending' | 'awaiting_otp' | 'posted' | 'failed' | 'expired' | 'canceled';

export interface AgentTx {
  id: string;
  kind: AgentTxKind;
  status: AgentTxStatus;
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
  codeSent?: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface AgentDashboard {
  agentCode: string;
  status: AgentStatus;
  asset: 'PKR';
  float: string;
  commission: string;
  lowFloat: boolean;
  today: {
    cashIn: { count: number; amount: string };
    cashOut: { count: number; amount: string };
    commission: string;
  };
  alerts: Array<{ kind: string; message: string }>;
  recent: AgentTx[];
}

export interface CommissionRow {
  id: string;
  kind: 'cash_in' | 'cash_out';
  source: 'own' | 'network';
  earned: string;
  amount: string;
  fee: string;
  servedBy: { agentId: string; agentCode: string; businessName: string | null } | null;
  createdAt: string;
}

export interface SettlementReport {
  agentId: string;
  agentCode: string;
  asset: 'PKR';
  period: { from: string; to: string | null; lastSettlementAt: string | null };
  activity: {
    cashIn: { count: number; amount: string };
    cashOut: { count: number; amount: string; fees: string };
    floatTopUps: string;
    floatReceived: string;
    floatGiven: string;
  };
  commission: { own: string; network: string; total: string };
  settleable: { commission: string; float: string };
  reconciliation: {
    float: { ledger: string; expected: string; difference: string };
    commission: { ledger: string; expected: string; difference: string };
    inFlight: number;
    matches: boolean;
  };
  settlements: Array<AgentTx & { commissionPart: string; floatPart: string }>;
}

export interface AgentReports {
  asset: 'PKR';
  days: number;
  series: Array<{
    day: string;
    cashIn: string;
    cashOut: string;
    operations: number;
    commission: string;
  }>;
  totals: { cashIn: string; cashOut: string; operations: number; commission: string };
}

export const agentsApi = {
  me: () => api.get<{ agent: AgentView | null; eligible: boolean; tier: string }>('/agents/me'),
  saveApplication: (body: {
    businessName?: string;
    shopAddress?: string;
    city?: string;
    phone?: string;
    requestedKind?: AgentKind;
  }) => api.post<AgentView>('/agents/onboard', body),
  uploadDocument: async (kind: string, file: File): Promise<AgentView> => {
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', file);
    const { getAccessToken } = await import('@/lib/api');
    const token = getAccessToken();
    const res = await fetch('/api/v1/agents/onboard/documents', {
      method: 'POST',
      body: form,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const data = (await res.json().catch(() => null)) as AgentView & {
      error?: { message?: string; code?: string };
    };
    if (!res.ok) {
      const { ApiError } = await import('@/lib/api');
      throw new ApiError(
        res.status,
        data?.error?.code ?? 'error',
        data?.error?.message ?? `Upload failed (${res.status})`,
      );
    }
    return data;
  },
  submit: () => api.post<AgentView>('/agents/onboard/submit', { agreementAccepted: true }),
  decline: () => api.post<{ declined: true }>('/agents/onboard/decline', {}),
  dashboard: () => api.get<AgentDashboard>('/agents/dashboard'),
  topUp: (amount: string, headers: Record<string, string>) =>
    api.post<AgentTx>('/agents/float/topup', { amount }, true, { ...idem('topup'), ...headers }),
  transactions: (q: { kind?: string; status?: string; cursor?: string | null } = {}) =>
    api.get<Page<AgentTx>>(
      `/agents/transactions?${new URLSearchParams(Object.entries({ kind: q.kind ?? '', status: q.status ?? '', cursor: q.cursor ?? '' }).filter(([, v]) => v)).toString()}`,
    ),
  lookup: (customer: string) =>
    api.get<{ customerLabel: string; eligible: boolean; reason: string | null }>(
      `/agents/customers/lookup?customer=${encodeURIComponent(customer)}`,
    ),
  startCash: (kind: 'cashin' | 'cashout', body: { customer: string; amount: string }) =>
    api.post<AgentTx>(`/agents/${kind}`, body, true, idem(kind)),
  cashOne: (id: string) => api.get<AgentTx>(`/agents/cash/${id}`),
  confirm: (id: string, code: string) =>
    api.post<AgentTx>(`/agents/cash/${id}/confirm`, { code }, true, idem('confirm')),
  resend: (id: string) => api.post<AgentTx>(`/agents/cash/${id}/resend`, {}),
  cancel: (id: string) => api.post<AgentTx>(`/agents/cash/${id}/cancel`, {}),
  commissions: (cursor?: string | null) =>
    api.get<
      Page<CommissionRow> & {
        summary: {
          asset: 'PKR';
          allTime: string;
          breakdown: { cashIn: string; cashOut: string; network: string };
          last7Days: string;
          projected30Days: string;
        };
      }
    >(`/agents/commissions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
  customers: () =>
    api.get<{
      data: Array<{
        customerUserId: string;
        customerLabel: string;
        cashIns: number;
        cashOuts: number;
        cashedIn: string;
        cashedOut: string;
        lastServedAt: string;
      }>;
    }>('/agents/customers'),
  reports: (days = 30) => api.get<AgentReports>(`/agents/reports?days=${days}`),
  exportCsv: () => fetchDocument('/agents/transactions/export'),
  settlement: () => api.get<SettlementReport>('/agents/settlement'),
  settle: (float: string, headers: Record<string, string>) =>
    api.post<AgentTx>('/agents/settlement', float ? { float } : {}, true, {
      ...idem('settle'),
      ...headers,
    }),
  network: () => api.get<{ data: AgentView[] }>('/agents/network'),
  invite: (handle: string) => api.post<AgentView>('/agents/network/invite', { handle }),
  transferFloat: (
    subAgentId: string,
    body: { amount: string; direction: 'distribute' | 'recall' },
    headers: Record<string, string>,
  ) =>
    api.post<AgentTx>(`/agents/network/${subAgentId}/float`, body, true, {
      ...idem('float'),
      ...headers,
    }),
  subTransactions: (subAgentId: string) =>
    api.get<Page<AgentTx>>(`/agents/network/${subAgentId}/transactions`),
};

// --- Rewards, missions, referrals, promo --------------------------------------------------------

export interface GrantView {
  id: string;
  kind: 'cashback' | 'referral_inviter' | 'referral_invitee' | 'promo' | 'mission';
  campaign: { code: string; name: string };
  status: 'pending' | 'posted' | 'failed';
  asset: 'PKR';
  amount: string;
  basis: string | null;
  description: string;
  createdAt: string;
}

export interface PointsView {
  id: string;
  kind: 'earn' | 'redeem';
  points: number;
  value: string;
  status: 'pending' | 'posted' | 'failed';
  description: string;
  createdAt: string;
}

export interface CampaignCard {
  code: string;
  name: string;
  description: string | null;
  kind: 'cashback' | 'referral' | 'mission' | 'promo';
  trigger: string | null;
  category: string | null;
  percent: number | null;
  maxPerGrant: string | null;
  endsAt: string | null;
}

export interface RewardsHub {
  asset: 'PKR';
  campaigns: CampaignCard[];
  points: {
    balance: number;
    value: string;
    earned: number;
    redeemed: number;
    minRedeem: number;
    redeemable: boolean;
    rule: string;
  };
  earned: { cashback: string; referrals: string; promo: string; missions: string; total: string };
  recent: GrantView[];
}

export interface Mission {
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
  reward: { kind: 'points' | 'cash'; points: number | null; amount: string | null };
  streak: number;
  resetsAt: string | null;
}

export interface ReferralOverview {
  code: string;
  link: string;
  asset: 'PKR';
  tiers: Array<{ from: number; to: number | null; amount: string }>;
  rewardedCount: number;
  pendingCount: number;
  nextReward: string;
  friendReward: string;
  qualifyingPayment: string;
  earned: string;
  invited: Array<{
    id: string;
    name: string;
    status: 'pending' | 'rewarded';
    joinedAt: string;
    qualifiedAt: string | null;
  }>;
  referredBy: { status: string; code: string } | null;
}

/** `GET /rewards/series` — the rewards-earned chart (M07 §2). */
export interface RewardsSeries {
  asset: 'PKR';
  days: number;
  series: Array<{ day: string; cashback: string; referrals: string; promo: string; missions: string; total: string; points: number }>;
  totals: { earned: string; points: number };
}

export const rewardsApi = {
  hub: () => api.get<RewardsHub>('/rewards'),
  grants: (cursor?: string | null) =>
    api.get<Page<GrantView>>(
      `/rewards/grants${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    ),
  points: (cursor?: string | null) =>
    api.get<Page<PointsView>>(
      `/rewards/points${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    ),
  redeem: (points: number) =>
    api.post<PointsView>('/rewards/redeem', { points }, true, idem('redeem')),
  series: (days = 30) => api.get<RewardsSeries>(`/rewards/series?days=${days}`),
  missions: () => api.get<{ data: Mission[] }>('/missions'),
  claim: (code: string) =>
    api.post<{
      mission: string;
      periodKey: string;
      points: PointsView | null;
      grant: GrantView | null;
    }>(`/missions/${code}/claim`, {}, true, idem('claim')),
  referrals: () => api.get<ReferralOverview>('/referrals'),
  applyReferral: (code: string) =>
    api.post<{ id: string; status: string; code: string }>('/referrals/apply', { code }),
  redeemPromo: (code: string) =>
    api.post<GrantView & { code: string }>('/promo/redeem', { code }, true, idem('promo')),
  promoHistory: () =>
    api.get<{
      data: Array<{
        code: string;
        description: string | null;
        amount: string | null;
        status: string;
        redeemedAt: string;
      }>;
    }>('/promo/history'),
};

// --- Statements -------------------------------------------------------------------------------------

export interface StatementView {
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

export const statementsApi = {
  list: () =>
    api.get<{
      data: StatementView[];
      months: string[];
      taxYears: Array<{ year: number; period: string; label: string }>;
    }>('/statements'),
  generate: (asset: string, month: string) =>
    api.post<StatementView>('/statements/generate', { asset, month }),
  taxSummary: (asset: string, year: string) =>
    api.post<StatementView & { buckets: Array<{ name: string; in: string; out: string }> }>(
      '/statements/tax-summary',
      { asset, year },
    ),
  taxCsv: (asset: string, year: string) =>
    fetchDocument(
      `/statements/tax-summary.csv?asset=${encodeURIComponent(asset)}&year=${encodeURIComponent(year)}`,
    ),
  proofOfFunds: (body: { asset: string; purpose?: string; addressee?: string }) =>
    api.post<StatementView>('/statements/proof-of-funds', body),
  download: (id: string) => fetchDocument(`/statements/${id}/download`),
  verify: (code: string) =>
    api.get<{
      valid: boolean;
      reference: string;
      holder: string;
      asset: string;
      total: string;
      asOf: string;
      addressee: string | null;
    }>(`/statements/verify/${encodeURIComponent(code)}`, false),
};

// --- Loans --------------------------------------------------------------------------------------

export type LoanStatus =
  'pending' | 'active' | 'overdue' | 'repaid' | 'defaulted' | 'recovered' | 'failed';

export interface LoanView {
  id: string;
  status: LoanStatus;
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
  installments: Array<{
    seq: number;
    dueAt: string;
    principal: string;
    charge: string;
    lateFee: string;
    amount: string;
    status: 'due' | 'overdue' | 'paid' | 'written_off';
    paidLate: boolean;
    paidAt: string | null;
  }>;
  nextInstallment: { seq: number; dueAt: string; amount: string; overdue: boolean } | null;
  repayments: Array<{
    id: string;
    amount: string;
    status: string;
    afterWriteOff: boolean;
    createdAt: string;
  }>;
  createdAt: string;
  userId?: string;
  /** Admin only: an early write-off asked for and waiting for a second reviewer (admin #53). */
  writeOffRequest?: { requestedBy: string; requestedAt: string; note: string } | null;
}

export interface Eligibility {
  eligible: boolean;
  reasons: string[];
  score: number;
  band: 'ineligible' | 'A' | 'B' | 'C' | 'D' | 'E';
  limit: string;
  factors: Array<{ key: string; points: number; detail: string }>;
  version: string;
  offer: {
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
    example: {
      principal: string;
      charge: string;
      total: string;
      dueAt: string;
      installments: Array<{ seq: number; dueAt: string; amount: string }>;
    } | null;
  };
  openLoan: LoanView | null;
}

export const loansApi = {
  eligibility: () => api.get<Eligibility>('/loans/eligibility'),
  list: () => api.get<{ data: LoanView[] }>('/loans'),
  one: (id: string) => api.get<LoanView>(`/loans/${id}`),
  apply: (amount: string) =>
    api.post<LoanView>('/loans', { amount, acceptTerms: true }, true, idem('loan')),
  repay: (id: string, mode: 'installment' | 'full') =>
    api.post<LoanView>(`/loans/${id}/repay`, { mode }, true, idem('repay')),
};

// --- The platform's side -------------------------------------------------------------------------

export interface CampaignView {
  id: string;
  code: string;
  name: string;
  description: string | null;
  kind: 'cashback' | 'referral' | 'mission' | 'promo';
  status: 'draft' | 'pending_approval' | 'active' | 'paused' | 'ended';
  trigger: string | null;
  category: string | null;
  percent: number | null;
  maxPerGrant: string | null;
  perUserLimit: number | null;
  asset: 'PKR';
  budget: string;
  spent: string;
  remaining: string;
  startsAt: string | null;
  endsAt: string | null;
  createdBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
}

export interface PromoCodeView {
  id: string;
  campaignId: string;
  code: string;
  description: string | null;
  reward: string;
  maxRedemptions: number;
  redeemed: number;
  expiresAt: string;
  status: 'active' | 'disabled';
  createdAt: string;
}

export const adminGrowthApi = {
  agents: (status = 'pending') => api.get<Page<AgentView>>(`/admin/agents?status=${status}`),
  agent: (id: string) =>
    api.get<{ agent: AgentView; subAgents: AgentView[]; recent: AgentTx[] }>(`/admin/agents/${id}`),
  agentTransactions: (id: string) => api.get<Page<AgentTx>>(`/admin/agents/${id}/transactions`),
  agentSettlement: (id: string) => api.get<SettlementReport>(`/admin/agents/${id}/settlement`),
  agentDocument: (id: string, docId: string) =>
    fetchDocument(`/admin/agents/${id}/documents/${docId}`),
  decide: (id: string, body: { decision: 'approve' | 'reject'; kind?: AgentKind; note?: string }) =>
    api.post<AgentView>(`/admin/agents/${id}/decide`, body),
  suspend: (id: string, note: string) =>
    api.post<AgentView>(`/admin/agents/${id}/suspend`, { note }),
  reinstate: (id: string) => api.post<AgentView>(`/admin/agents/${id}/reinstate`, {}),
  campaigns: () => api.get<{ data: CampaignView[] }>('/admin/campaigns'),
  campaign: (id: string) =>
    api.get<{
      campaign: CampaignView;
      stats: { paid: number; people: number; pending: number; ledgerSpent: string | null };
      recent: GrantView[];
    }>(`/admin/campaigns/${id}`),
  createCampaign: (body: Record<string, unknown>) =>
    api.post<CampaignView>('/admin/campaigns', body),
  campaignAction: (
    id: string,
    action: 'submit' | 'approve' | 'reject' | 'pause' | 'resume' | 'end',
  ) => api.post<CampaignView>(`/admin/campaigns/${id}/${action}`, {}),
  rewardsOverview: () =>
    api.get<{
      asset: 'PKR';
      points: {
        outstandingPoints: number;
        pointsEarned: number;
        pointsRedeemed: number;
        holders: number;
        liability: string;
        ledger: string | null;
        matches: boolean | null;
      };
      campaigns: CampaignView[];
      missions: Array<{
        code: string;
        title: string;
        metric: string;
        target: number;
        period: string;
        reward: string;
        active: boolean;
        claims: number;
      }>;
      promoCodes: PromoCodeView[];
    }>('/admin/rewards'),
  createPromo: (body: {
    campaignId: string;
    code: string;
    reward: string;
    maxRedemptions: number;
    expiresAt: string;
    description?: string;
  }) => api.post<PromoCodeView>('/admin/rewards/promo-codes', body),
  promoStatus: (id: string, on: boolean) =>
    api.post<PromoCodeView>(`/admin/rewards/promo-codes/${id}/${on ? 'enable' : 'disable'}`, {}),
  loans: (status?: string) =>
    api.get<{
      asset: 'PKR';
      counts: Record<'active' | 'overdue' | 'defaulted' | 'repaid' | 'recovered', number>;
      lent: string;
      owed: string;
      writtenOff: string;
      recoveredPrincipal: string;
      pool: { limit: string; used: string };
      receivable: { expected: string; ledger: string | null; matches: boolean | null };
      dayLengthSeconds: number;
      data: LoanView[];
    }>(`/admin/loans${status ? `?status=${status}` : ''}`),
  scoreConfig: () =>
    api.get<{
      version: string;
      base: number;
      clamp: [number, number];
      factors: Array<{ key: string; rule: string }>;
      bands: Array<{ band: string; from: number; limit: string }>;
    }>('/admin/loans/score-config'),
  /** Asks for an early write-off; a different reviewer approves it. */
  writeOff: (id: string, note: string) =>
    api.post<LoanView>(`/admin/loans/${id}/write-off`, { note }),
  approveWriteOff: (id: string) => api.post<LoanView>(`/admin/loans/${id}/write-off/approve`, {}),
  cancelWriteOff: (id: string) => api.post<LoanView>(`/admin/loans/${id}/write-off/cancel`, {}),
};

/** Saves a document response (PDF, CSV) as a download. */
export async function saveDocument(res: Response, fallbackName: string): Promise<void> {
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') ?? '';
  const name = /filename="([^"]+)"/.exec(cd)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
