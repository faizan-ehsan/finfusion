'use client';

import { api, fetchDocument } from '@/lib/api';
import type { Page } from '@/lib/page';

/**
 * The M04 surface: bills, top-ups, donations, vouchers, remittance, payouts,
 * savings and insights.
 *
 * Separate from `payments.ts`, which owns M03 (P2P, requests, links, bank
 * rails, scheduling). One file per module rather than one growing file, because
 * the alternative was a 3,000-line client where finding the bill types means
 * scrolling past the payout ones.
 *
 * ## Every amount is a decimal string
 *
 * ADR-006, all the way to the edge. A `number` here would be the one place the
 * platform's integer-minor-unit discipline leaks — `0.1 + 0.2` in a browser is
 * the same 0.30000000000000004 it is anywhere else, and a UI that adds two
 * amounts to show a total would produce it. Amounts arrive as strings from the
 * service and stay strings until they are rendered.
 *
 * ## Idempotency keys are generated here, not by the server
 *
 * Every route that moves money requires one. Generating it at the call site
 * means a user who taps Confirm twice sends the *same* key twice and pays once,
 * which is the entire point — a key minted per request would defeat it. Callers
 * that need retry-safety across a remount pass their own.
 */

/** A fresh idempotency key. Callers may supply their own to survive a remount. */
export function idempotencyKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const idem = (key: string) => ({ 'idempotency-key': key });

// --- Bills (screens 35–38) ---------------------------------------------------

export type BillerCategory =
  | 'electricity'
  | 'gas'
  | 'water'
  | 'telecom'
  | 'internet'
  | 'tv'
  | 'education'
  | 'government'
  | 'insurance';

export interface Biller {
  id: string;
  name: string;
  category: BillerCategory;
  referenceHint: string;
  referenceLength: number;
  chargesSurcharge: boolean;
  /** Sandbox reference suffixes that force an outcome. Present on the first row only. */
  triggers?: Record<string, string>;
}

export interface Bill {
  id: string;
  billerId: string;
  billerName: string;
  category: BillerCategory;
  reference: string;
  customerName: string;
  period: string;
  asset: string;
  amount: string;
  surcharge: string;
  fee: string;
  total: string;
  dueDate: string;
  status: 'fetched' | 'paid' | 'expired' | 'failed';
  entryId: string | null;
  paidAt: string | null;
}

export interface SavedBiller {
  id: string;
  billerId: string;
  billerName: string;
  reference: string;
  nickname: string | null;
}

export const bills = {
  directory: (category?: BillerCategory) =>
    api.get<Page<Biller>>(`/billers${category ? `?category=${category}` : ''}`),

  /**
   * Looks a bill up. Idempotent on `(biller, reference, period)` server-side, so
   * reopening the screen returns the same bill rather than a second one.
   */
  fetch: (billerId: string, reference: string) =>
    api.post<Bill>('/bills/fetch', { billerId, reference }),

  pay: (billId: string) => api.post<Bill>(`/bills/${billId}/pay`, {}),

  history: (limit = 20) => api.get<Page<Bill>>(`/bills/history?limit=${limit}`),

  saved: () => api.get<Page<SavedBiller>>('/bills/saved'),
  save: (billerId: string, reference: string, nickname?: string) =>
    api.post<SavedBiller>('/bills/saved', { billerId, reference, nickname }),
  forget: (id: string) => api.del<void>(`/bills/saved/${id}`),
};

// --- Auto-pay (screen 38) ----------------------------------------------------

/** `active` pays; `paused` is the safeguard having fired; `cancelled` is gone. */
export type AutopayStatus = 'active' | 'paused' | 'cancelled';

/**
 * Mirrors `AutopayView` in `autopay.service.ts`, field for field.
 *
 * It did not, until an audit after the first P4.10 commit. This interface said
 * `cap`, `enabled`, `paused` and `pauseReason`; the service returns `maxAmount`,
 * `payDaysBefore` and a three-valued `status`. Nothing caught it, because a
 * hand-written client type is only ever checked against itself — the screen
 * compiled, and would have rendered an always-off toggle beside an `undefined`
 * cap. `scripts/verify-client-contracts.mjs` now fails the build on that.
 */
export interface AutopayRule {
  id: string;
  billerId: string;
  billerName: string;
  category: string;
  reference: string;
  asset: string;
  /** The per-payment ceiling, major units. Enforced server-side. */
  maxAmount: string;
  /** How many days before the due date the rule attempts payment. */
  payDaysBefore: number;
  status: AutopayStatus;
  consecutiveFailures: number;
  lastRunAt: string | null;
  lastBillId: string | null;
  lastError: string | null;
  nextCheckAt: string | null;
  createdAt: string;
}

export interface AutopayRun {
  id: string;
  period: string;
  status: string;
  reason: string | null;
  attempts: number;
  at: string;
}

export const autopay = {
  list: () => api.get<Page<AutopayRule>>('/autopay'),
  one: (id: string) => api.get<AutopayRule>(`/autopay/${id}`),
  runs: (id: string) => api.get<Page<AutopayRun>>(`/autopay/${id}/runs`),

  /**
   * Bodies match `CreateAutopayDto` / `UpdateAutopayDto` exactly.
   *
   * `maxAmount` is required and this used to send `cap`, which meant every
   * attempt to create a rule failed validation — a whole screen that could not
   * complete its one job, in a commit whose gates were green. `payDaysBefore` is
   * the "schedule" screen 38 asks for.
   */
  create: (
    body: {
      billerId: string;
      reference: string;
      maxAmount: string;
      payDaysBefore?: number;
      asset?: string;
    },
    key: string,
  ) => api.post<AutopayRule>('/autopay', body, true, idem(key)),

  update: (id: string, body: { enabled?: boolean; maxAmount?: string; payDaysBefore?: number }) =>
    api.patch<AutopayRule>(`/autopay/${id}`, body),

  remove: (id: string) => api.del<void>(`/autopay/${id}`),
};

// --- Top-ups, donations, vouchers (screens 39–42) ----------------------------

export interface Operator {
  id: string;
  name: string;
  country: string;
  minAmount: string;
  maxAmount: string;
  triggers?: Record<string, string>;
}

export interface Bundle {
  id: string;
  operatorId: string;
  name: string;
  kind: 'data' | 'calls' | 'combo';
  validityDays: number;
  price: string;
  summary: string;
}

export interface Topup {
  id: string;
  operatorName: string;
  msisdn: string;
  bundleName: string | null;
  asset: string;
  amount: string;
  fee: string;
  total: string;
  status: string;
  createdAt: string;
}

export interface SavedNumber {
  id: string;
  msisdn: string;
  label: string;
  operatorId: string | null;
}

export const topups = {
  operators: (country?: string) =>
    api.get<Page<Operator>>(`/topups/operators${country ? `?country=${country}` : ''}`),
  bundles: (operatorId?: string, kind?: string) => {
    const q = new URLSearchParams();
    if (operatorId) q.set('operatorId', operatorId);
    if (kind) q.set('kind', kind);
    return api.get<Page<Bundle>>(`/topups/bundles${q.toString() ? `?${q.toString()}` : ''}`);
  },
  /** Longest-prefix operator detection. The number is the counterparty, not the operator. */
  detect: (msisdn: string) =>
    api.get<{
      msisdn: string;
      national: string;
      confident: boolean;
      international: boolean;
      operator: Operator | null;
    }>(`/topups/detect?msisdn=${encodeURIComponent(msisdn)}`),
  create: (
    body: { msisdn: string; asset: string; amount?: string; bundleId?: string; operatorId?: string },
    key: string,
  ) => api.post<Topup>('/topups', body, true, idem(key)),
  history: (limit = 20) => api.get<Page<Topup>>(`/topups/history?limit=${limit}`),
  numbers: () => api.get<Page<SavedNumber>>('/topups/numbers'),
  saveNumber: (msisdn: string, label: string) =>
    api.post<SavedNumber>('/topups/numbers', { msisdn, label }),
  forgetNumber: (id: string) => api.del<void>(`/topups/numbers/${id}`),
};

export interface Cause {
  id: string;
  name: string;
  category: string;
  summary: string;
  suggested: string[];
}

export interface Donation {
  id: string;
  causeName: string;
  asset: string;
  amount: string;
  anonymous: boolean;
  /**
   * Always `false` today.
   *
   * The column, the DTO and the event contract all carry it, and
   * `POST /donations` **rejects** `recurring: true` with a readable message and
   * `{ field: 'recurring', issue: 'not_implemented' }`. Screen 41 lists the
   * recurring option under Notes rather than Functions, so the field is carried
   * here — not omitted — to keep the client's picture of a donation the same
   * shape as the server's. `donate()` deliberately does not accept it: a body
   * field whose only possible accepted value is `false` is noise.
   */
  recurring: boolean;
  status: string;
  createdAt: string;
}

export const donations = {
  causes: (category?: string) =>
    api.get<Page<Cause>>(`/donations/causes${category ? `?category=${category}` : ''}`),
  donate: (
    body: { causeId: string; asset: string; amount: string; anonymous?: boolean },
    key: string,
  ) => api.post<Donation>('/donations', body, true, idem(key)),
  history: (limit = 20) => api.get<Page<Donation>>(`/donations/history?limit=${limit}`),
};

export interface Voucher {
  id: string;
  asset: string;
  amount: string;
  status: 'active' | 'redeemed' | 'expired' | 'void';
  codePrefix: string;
  /** Returned **once**, at purchase. Never stored, never in a receipt or a log. */
  code?: string;
  note: string | null;
  expiresAt: string;
  redeemedAt: string | null;
}

export const vouchers = {
  denominations: () => api.get<Page<number>>('/vouchers/denominations'),
  mine: () => api.get<Page<Voucher>>('/vouchers'),
  buy: (body: { asset: string; amount: string; note?: string }, key: string) =>
    api.post<Voucher>('/vouchers', body, true, idem(key)),
  redeem: (code: string) => api.post<Voucher>('/vouchers/redeem', { code }),
};

// --- Remittance (screens 43–45) ----------------------------------------------

export type DeliveryMethod = 'wallet' | 'bank' | 'cash_pickup';

export interface Corridor {
  id: string;
  sendCountry: string;
  receiveCountry: string;
  sendAsset: string;
  receiveAsset: string;
  spreadBps: number;
  delivery: Array<{ method: DeliveryMethod; estimatedMinutes: number; available: boolean }>;
  triggers?: Record<string, string>;
}

export interface QuoteOption {
  quoteId: string;
  delivery: DeliveryMethod;
  available: boolean;
  sendAmount: string;
  fee: string;
  receiveAmount: string;
  rate: string;
  /** The market mid rate, shown beside ours — the "Wise-style transparency" P04 asks for. */
  midRate: string;
  spreadBps: number;
  estimatedMinutes: number;
  expiresAt: string;
}

export interface Remittance {
  id: string;
  corridorId: string;
  sendAsset: string;
  receiveAsset: string;
  delivery: DeliveryMethod;
  sendAmount: string;
  fee: string;
  receiveAmount: string;
  rate: string;
  recipientName: string;
  recipientDetail: string;
  status: 'quoted' | 'funded' | 'compliance_hold' | 'processing' | 'delivered' | 'refunded' | 'failed';
  partnerRef: string | null;
  complianceReason: string | null;
  failureReason: string | null;
  createdAt: string;
  deliveredAt: string | null;
  timeline: Array<{ status: string; stage: string | null; reason: string | null; at: string }>;
  stages: readonly string[];
}

export interface RemitRecipient {
  id: string;
  corridorId: string;
  nickname: string;
  fullName: string;
  delivery: DeliveryMethod;
  /** Masked. The destination is deliberately not editable — see the service README. */
  detailMasked: string;
  bankName: string | null;
  lastUsedAt: string | null;
}

export const remit = {
  corridors: (sendAsset?: string, country?: string) => {
    const q = new URLSearchParams();
    if (sendAsset) q.set('sendAsset', sendAsset);
    if (country) q.set('country', country);
    return api.get<Page<Corridor>>(`/remit/corridors${q.toString() ? `?${q.toString()}` : ''}`);
  },
  /** Prices *every* delivery method, so screen 43's comparison has something to compare. */
  quote: (body: { corridorId: string; sendAmount: string; delivery?: DeliveryMethod }) =>
    api.post<{ corridorId: string; sendAsset: string; receiveAsset: string; options: QuoteOption[] }>(
      '/remit/quote',
      body,
    ),
  /**
   * Matches `CreateRemittanceDto`.
   *
   * No `bankName`: the DTO does not accept one, and this used to send it. The
   * bank is a property of the *recipient*, captured by `saveRecipient` — sending
   * it here was the client inventing a field, which is how the same audit found
   * three of these.
   *
   * `saveAs` is the DTO's own affordance for remembering a new recipient in the
   * same call, so screen 43 does not have to make a second round trip.
   */
  create: (
    body: {
      quoteId: string;
      recipientId?: string;
      recipientName?: string;
      recipientDetail?: string;
      reference?: string;
      saveAs?: string;
    },
    key: string,
  ) => api.post<Remittance>('/remit', body, true, idem(key)),
  one: (id: string) => api.get<Remittance>(`/remit/${id}`),
  history: (limit = 20) => api.get<Page<Remittance>>(`/remit/history?limit=${limit}`),
  recipients: (corridorId?: string) =>
    api.get<Page<RemitRecipient>>(
      `/remit/recipients${corridorId ? `?corridorId=${corridorId}` : ''}`,
    ),
  saveRecipient: (body: {
    corridorId: string;
    nickname: string;
    fullName: string;
    delivery: DeliveryMethod;
    detail: string;
    bankName?: string;
  }) => api.post<RemitRecipient>('/remit/recipients', body),
  renameRecipient: (id: string, body: { nickname?: string; fullName?: string; bankName?: string }) =>
    api.patch<RemitRecipient>(`/remit/recipients/${id}`, body),
  forgetRecipient: (id: string) => api.del<void>(`/remit/recipients/${id}`),
};

// --- Mass payouts (screens 46–47) --------------------------------------------

export type PayoutBatchStatus =
  | 'validating'
  | 'invalid'
  | 'awaiting_approval'
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * A row the validator would not accept, as it appears on `PayoutBatch.rejected`.
 *
 * Mirrors `RejectedRow` in `payouts/validate.ts`. It did not until a live walk:
 * this said `{ rowNumber, recipient, amount, issue }`, the service returns
 * `{ rowNumber, value, field, error }`, and every consumer therefore rendered
 * three empty columns beside a reason. Nothing caught it because the type was
 * hand-written and the tests never rejected a row.
 *
 * `value` is the offending cell echoed back — which may be an account number, an
 * amount, or a name depending on `field`. That is why it is not called
 * `recipient`: the validator does not know which column failed until it looks.
 */
export interface RejectedRow {
  rowNumber: number;
  /** The offending value, echoed so the uploader can find it. */
  value: string;
  /** Which mapped column it came from — `recipient`, `amount`, `name`. */
  field: string;
  error: string;
}

/**
 * A row rejected by the **422**, which is a different shape again.
 *
 * `POST /payouts/batches/csv` answers 422 when nothing could be paid, and the
 * per-row detail rides in the standard error envelope as `error.details` —
 * `{ field, issue, row, value }`. Similar to `RejectedRow` and deliberately not
 * the same object, because one is a property of a created batch and the other is
 * a validation error that created nothing.
 */
export interface RejectedDetail {
  field?: string;
  issue: string;
  row?: number;
  value?: string;
}

export interface PayoutBatch {
  id: string;
  status: PayoutBatchStatus;
  asset: string;
  filename: string | null;
  source: string;
  itemCount: number;
  paidCount: number;
  failedCount: number;
  skippedCount: number;
  total: string;
  paid: string;
  rejected: RejectedRow[];
  requiresApproval: boolean;
  approvedBy: string | null;
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface PayoutItem {
  id: string;
  rowNumber: number;
  destination: 'wallet' | 'bank';
  recipient: string;
  recipientName: string | null;
  amount: string;
  status: 'pending' | 'paid' | 'failed' | 'skipped';
  error: string | null;
  entryId: string | null;
  attempts: number;
}

export const payouts = {
  list: (limit = 20) => api.get<Page<PayoutBatch>>(`/payouts/batches?limit=${limit}`),
  one: (id: string) => api.get<PayoutBatch>(`/payouts/batches/${id}`),
  items: (id: string, limit = 100, offset = 0) =>
    api.get<Page<PayoutItem>>(`/payouts/batches/${id}/items?limit=${limit}&offset=${offset}`),

  /**
   * Uploads a CSV.
   *
   * A **201 with `rejected` rows** is the normal partial outcome — some rows
   * were unusable, the rest are queued. A **422** means nothing could be paid,
   * carries the same per-row detail, and creates no batch. Screen 46 has to
   * render both, which is why `ApiError.details` matters here.
   */
  createFromCsv: (
    body: {
      csv: string;
      asset: string;
      filename?: string;
      requireApproval?: boolean;
      mapping?: Record<string, string>;
    },
    key: string,
  ) => api.post<PayoutBatch>('/payouts/batches/csv', body, true, idem(key)),

  /**
   * The reconciliation report screen 47 offers for download.
   *
   * **A file, not JSON.** The endpoint answers `text/csv` with a
   * `content-disposition` filename, because what a finance team does with this
   * is open it beside their own ledger. The totals ride in `x-payout-*` headers
   * precisely so a progress screen can show them without downloading and
   * parsing the body.
   *
   * So this goes through `fetchDocument` rather than `api.get` — the latter
   * would try to parse a CSV as JSON — and returns the blob, the filename the
   * server chose, and the header summary.
   *
   * Per ADR-010 and ADR-011: a batch is a scheduling construct that posts
   * nothing itself, so reconciliation is what proves the item postings sum to
   * what left the funding account. Every `paid` row names a ledger entry, which
   * is what makes the report checkable against the ledger rather than against
   * another copy of itself.
   */
  reconciliation: async (id: string) => {
    const res = await fetchDocument(`/payouts/batches/${id}/reconciliation`);
    if (!res.ok) throw new Error(`Reconciliation report unavailable (${res.status})`);

    const disposition = res.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);

    return {
      blob: await res.blob(),
      filename: match?.[1] ?? `payout-${id}-reconciliation.csv`,
      summary: {
        paid: res.headers.get('x-payout-paid'),
        failed: res.headers.get('x-payout-failed'),
        paidTotal: res.headers.get('x-payout-paid-total'),
      },
    };
  },

  /**
   * The second person's decision. `decision` is **required** by
   * `ApproveBatchDto` — this used to post `{}`, so the approve button on both
   * the user and admin screens would have failed validation every time.
   *
   * Reject is the same endpoint, which is right: a batch waiting on a second
   * person has exactly two outcomes and both are that person's to record.
   */
  decide: (id: string, decision: 'approve' | 'reject', key: string, note?: string) =>
    api.post<PayoutBatch>(
      `/payouts/batches/${id}/approve`,
      { decision, ...(note ? { note } : {}) },
      true,
      idem(key),
    ),
  retry: (id: string, key: string) =>
    api.post<PayoutBatch>(`/payouts/batches/${id}/retry`, {}, true, idem(key)),
  cancel: (id: string) => api.post<PayoutBatch>(`/payouts/batches/${id}/cancel`, {}),
};

// --- Savings (screens 54–56) -------------------------------------------------

export interface Pocket {
  id: string;
  name: string;
  kind: 'goal' | 'term';
  status: 'open' | 'matured' | 'closed';
  asset: string;
  /** Read from the ledger sub-account, never from a column. */
  balance: string;
  goal: string | null;
  targetDate: string | null;
  progress: number | null;
  term: {
    principal: string;
    rateBps: number;
    termDays: number;
    maturesAt: string;
    accrued: string;
    projected: string;
  } | null;
  createdAt: string;
}

export interface PocketMovement {
  id: string;
  source: 'manual' | 'round_up' | 'auto_save' | 'profit' | 'withdrawal' | 'maturity';
  /** Signed: a withdrawal is negative, so history does not read as all deposits. */
  amount: string;
  entryId: string;
  note: string | null;
  at: string;
}

export interface SavingsRule {
  id: string;
  pocketId: string;
  kind: 'round_up' | 'auto_save';
  enabled: boolean;
  roundTo: string | null;
  maxRoundUp: string | null;
  amount: string | null;
  cadence: 'daily' | 'weekly' | 'monthly' | null;
  nextRunAt: string | null;
}

export const savings = {
  pockets: (includeClosed = false) =>
    api.get<Page<Pocket>>(`/savings/pockets?includeClosed=${includeClosed}`),
  one: (id: string) => api.get<Pocket>(`/savings/pockets/${id}`),
  create: (
    body: { name: string; asset: string; goal?: string; targetDate?: string; openingDeposit?: string },
    key: string,
  ) => api.post<Pocket>('/savings/pockets', body, true, idem(key)),
  update: (id: string, body: { name?: string; goal?: string; targetDate?: string }) =>
    api.patch<Pocket>(`/savings/pockets/${id}`, body),
  deposit: (id: string, amount: string, key: string) =>
    api.post<Pocket>(`/savings/pockets/${id}/deposit`, { amount }, true, idem(key)),
  withdraw: (id: string, amount: string, key: string) =>
    api.post<Pocket>(`/savings/pockets/${id}/withdraw`, { amount }, true, idem(key)),
  close: (id: string, key: string) =>
    api.post<Pocket>(`/savings/pockets/${id}/close`, {}, true, idem(key)),
  movements: (id: string, limit = 50) =>
    api.get<Page<PocketMovement>>(`/savings/pockets/${id}/movements?limit=${limit}`),

  /**
   * What a term would pay, before committing.
   *
   * The same arithmetic the accrual job runs — `dailyProfit × days`, not the
   * closed form — so the number on screen 56 is the number that gets paid.
   */
  project: (principal: string, termDays: number, asset = 'USD') =>
    api.post<{ principal: string; termDays: number; rateBps: number; projectedProfit: string }>(
      '/savings/projection',
      { principal, termDays, asset },
    ),
  openTerm: (
    body: { name: string; asset: string; principal: string; termDays: number },
    key: string,
  ) => api.post<Pocket>('/savings/deposits', body, true, idem(key)),

  rules: () => api.get<Page<SavingsRule>>('/savings/rules'),
  setRule: (body: {
    pocketId: string;
    kind: 'round_up' | 'auto_save';
    enabled?: boolean;
    roundTo?: string;
    maxRoundUp?: string;
    amount?: string;
    cadence?: 'daily' | 'weekly' | 'monthly';
  }) => api.post<{ data: SavingsRule }>('/savings/rules', body),
  removeRule: (id: string) => api.del<void>(`/savings/rules/${id}`),
};

// --- Budgeting analytics (screen 17) -----------------------------------------

export interface Category {
  slug: string;
  label: string;
  labelUr: string;
  parent: string | null;
  isSpending: boolean;
  isIncome: boolean;
}

export interface SpendView {
  from: string;
  to: string;
  currency: 'USD';
  total: string;
  categories: Array<{
    slug: string;
    label: string;
    labelUr: string;
    parent: string | null;
    total: string;
    share: number;
    count: number;
  }>;
  /** Savings and self-transfers: reported, not counted. */
  excluded: Array<{ slug: string; label: string; total: string }>;
  merchants: Array<{ name: string; total: string; count: number }>;
}

export interface CashflowMonth {
  month: string;
  in: string;
  out: string;
  /** `out` minus savings and self-transfers. The gap between them is the point. */
  spent: string;
  net: string;
}

export interface CategorisedTx {
  kind: string;
  id: string;
  category: string;
  source: 'rule' | 'manual' | 'model';
  confidence: number;
  needsReview: boolean;
  reason: string | null;
  direction: 'in' | 'out';
  asset: string;
  amountMinor: string;
  counterparty: string | null;
  occurredAt: string;
}

export interface Budget {
  id: string;
  category: string;
  period: string;
  asset: string;
  amount: string;
  spent: string;
  remaining: string;
  usedPercent: number;
  overBudget: boolean;
}

export const insights = {
  categories: () => api.get<Page<Category>>('/insights/categories'),
  spend: (from?: string, to?: string) => {
    const q = new URLSearchParams();
    if (from) q.set('from', from);
    if (to) q.set('to', to);
    return api.get<SpendView>(`/insights/spend${q.toString() ? `?${q.toString()}` : ''}`);
  },
  cashflow: (months = 6) =>
    api.get<{ currency: 'USD'; months: CashflowMonth[] }>(`/insights/cashflow?months=${months}`),
  transactions: (opts: { review?: boolean; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.review) q.set('review', 'true');
    if (opts.limit) q.set('limit', String(opts.limit));
    return api.get<Page<CategorisedTx>>(
      `/insights/transactions${q.toString() ? `?${q.toString()}` : ''}`,
    );
  },
  recategorise: (kind: string, id: string, category: string) =>
    api.patch<CategorisedTx>(`/insights/transactions/${kind}/${id}`, { category }),
  budgets: () => api.get<Page<Budget>>('/insights/budgets'),
  setBudget: (body: { category: string; asset: string; amount: string }) =>
    api.put<Budget>('/insights/budgets', body),
  removeBudget: (id: string) => api.del<void>(`/insights/budgets/${id}`),
};
