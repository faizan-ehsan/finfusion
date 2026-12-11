'use client';

import { api } from './api';

/**
 * The payments surface of the API (M03 §8), typed once so fifteen screens do not
 * each invent their own shape for a payment.
 *
 * Every list follows api-standards §4: `{ data, meta: { nextCursor, hasMore } }`.
 */

// --- Shared shapes -------------------------------------------------------------

/*
 * Re-exported, not redeclared.
 *
 * This file used to define `Page<T>` inline and `payments-ii.ts` (M04) declared
 * a structurally identical one of its own. Two hand-written copies of the doc 12
 * §4 envelope are two things that can drift — and the drift would be silent,
 * because TypeScript matches them structurally and would keep compiling right up
 * until one gained a field the other lacked.
 *
 * The re-export keeps every existing `import { type Page } from './payments'`
 * working while there is only one definition to change. The `import` beside it
 * is not redundant: `export … from` re-exports without binding the name locally,
 * and this file uses `Page<T>` in its own signatures.
 */
import type { Page, PageMeta } from './page';
export type { Page, PageMeta };

export interface ResolvedRecipient {
  userId: string;
  displayName: string;
  tag: string | null;
  avatarKey: string | null;
  matchedOn: 'tag' | 'email' | 'phone' | 'direct';
}

export interface Payment {
  id: string;
  status: 'pending' | 'settled' | 'failed';
  asset: string;
  amount: string;
  fee: string;
  note: string | null;
  entryId: string | null;
  replayed?: boolean;
  recipient?: { displayName: string; handle?: string };
  createdAt: string;
}

/** One side of a movement — both are always present (see the activity service). */
export interface ActivityParty {
  name: string;
  detail: string | null;
  isSelf: boolean;
}

/**
 * Every kind the unified feed carries — mirrors `ActivityKind` in the payments
 * service. It said three for two phases while the server sent eleven, so a bill
 * or a top-up rendered as plain "Sent"; the type is now the whole list.
 */
export type ActivityKind =
  | 'payment'
  | 'transfer'
  | 'link_payment'
  | 'bill'
  | 'topup'
  | 'donation'
  | 'voucher'
  | 'remittance'
  | 'merchant_payment'
  | 'merchant_refund'
  | 'merchant_withdrawal'
  | 'card'
  /** M07 (P7.2): cash handed over at an agent's counter — `category` says which way. */
  | 'agent_cash';

export const ACTIVITY_KINDS: readonly ActivityKind[] = [
  'payment',
  'transfer',
  'link_payment',
  'bill',
  'topup',
  'donation',
  'voucher',
  'remittance',
  'merchant_payment',
  'merchant_refund',
  'merchant_withdrawal',
  'card',
  'agent_cash',
];

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  direction: 'out' | 'in';
  status: string;
  asset: string;
  amount: string;
  fee: string;
  total: string;
  from: ActivityParty;
  to: ActivityParty;
  counterparty: string;
  counterpartyDetail: string | null;
  note: string | null;
  occurredAt: string;
  entryId: string | null;
  category: string;
}

/**
 * An address-book entry, owned by the user-profile service (`GET /contacts`).
 * The user typed this name themselves.
 */
export interface Contact {
  id: string;
  name: string;
  tag: string | null;
  email: string | null;
  phone: string | null;
  favorite: boolean;
}

/**
 * Someone the user actually transacts with, from the payments service
 * (`GET /payments/recents` and `/payments/favorites`).
 *
 * A different thing from `Contact` and a different shape, which is what the
 * recipient picker got wrong: it was typed as `Contact[]`, so `name` was
 * `undefined` at runtime and `initials(name)` threw before the screen could
 * paint. TypeScript could not catch it because the lie was in the annotation on
 * the fetch, and past that point every consumer type-checked perfectly against
 * a shape the server never sends.
 */
export interface Counterparty {
  userId: string;
  displayName: string;
  /** Without the `@`. Null for someone who never claimed one — such a person
   *  cannot be addressed from the picker, since the send API takes a handle. */
  tag: string | null;
  /** Null for a favourite who has never been paid. */
  lastAt: string | null;
  count: number;
  direction: 'sent' | 'received' | 'both' | null;
  favorite: boolean;
}

/**
 * A money request or split, mirroring `RequestView` in the payments service.
 *
 * Previously declared `amount`, `from.displayName` and `items[].displayName` —
 * none of which the API sends. `/request/[id]` rendered its hero amount and
 * every participant's name as undefined, and `direction` was invented outright.
 */
export interface RequestItem {
  id: string;
  kind: string;
  status: string;
  asset: string;
  /** What is owed in total. There is no per-request `amount`. */
  total: string;
  /** Settled so far, for the progress bar. */
  paidTotal: string;
  splitMethod: string | null;
  note: string | null;
  requesterUserId: string;
  requesterName: string | null;
  expiresAt: string | null;
  createdAt: string;
  items: Array<{
    id: string;
    payeeUserId: string | null;
    payeeName: string | null;
    amount: string;
    status: string;
    paymentId: string | null;
    reminderCount: number;
  }>;
}

export interface PaymentLink {
  /**
   * `linkId`, not `id` — the one view in the payments service that names its
   * key this way (`PublicLinkView`, which `OwnerLinkView` extends).
   *
   * This was declared as `id: string` with `linkId?: string` alongside, so
   * `/links` rendered every row as a link to `/links/undefined` and React saw a
   * list of identical undefined keys. The optional second field is what made it
   * type-check: it let the real field be present without ever being the one
   * anything read.
   */
  linkId: string;
  url: string;
  token?: string;
  asset: string;
  amount: string | null;
  reusable: boolean;
  status: 'active' | 'paid' | 'cancelled' | 'expired';
  title: string | null;
  paidCount: number;
  paidTotal: string;
  expiresAt: string | null;
  createdAt: string;
}

/**
 * One priced rail, as `GET /transfers/bank/quote` returns it.
 *
 * There is no `available` flag — that was invented client-side, and since the
 * server never sent it, `options.filter(o => o.available)` matched nothing and
 * no rail could ever be selected. The real signal is `maxUsd`: a rail carries
 * the transfer if the amount fits under its ceiling. Derived by `railFits`
 * below, so the rule lives in one place rather than in each screen.
 */
export interface BankQuoteOption {
  rail: 'instant' | 'wire';
  label: string;
  description: string;
  fee: string;
  total: string;
  etaSeconds: number;
  /** Ceiling for this rail, major units. */
  maxUsd: string;
}

export interface BankQuote {
  asset: string;
  amount: string;
  /** `rails`, not `options` — the client read the wrong key and got undefined. */
  rails: BankQuoteOption[];
}

/**
 * Whether a rail can carry this amount.
 *
 * The blank check is not redundant: `Number('')` is `0`, not `NaN`, so an empty
 * amount field passed `Number.isFinite` and compared 0 <= max — meaning every
 * rail reported itself available before the user had typed anything. The bank
 * transfer screen showed a full set of usable options for an amount that did
 * not exist yet.
 */
export function railFits(option: BankQuoteOption, amount: string): boolean {
  if (amount.trim() === '') return false;
  const a = Number(amount);
  const max = Number(option.maxUsd);
  return Number.isFinite(a) && Number.isFinite(max) && a <= max;
}

export interface Transfer {
  id: string;
  rail: 'instant' | 'wire';
  status: 'initiated' | 'processing' | 'settled' | 'returned' | 'failed';
  asset: string;
  amount: string;
  fee: string;
  total: string;
  /**
   * One nested object, not two flat fields.
   *
   * Declared here as `beneficiaryIban` / `beneficiaryTitle` /
   * `estimatedSettlementAt` — none of which the API has ever sent. Found by
   * `scripts/verify-contracts.mjs` on its first run, which is the entire reason
   * that script exists.
   */
  beneficiary: { iban: string; formatted: string; title: string; bank: string | null };
  externalRef: string | null;
  etaAt: string | null;
  failureReason: string | null;
  createdAt: string;
  timeline?: Array<{ status: string; reason: string | null; at: string }>;
}

/** A schedule's recurrence rule, as the payments service stores it. */
export interface ScheduleRule {
  freq: 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval: number;
  hour: number;
  minute: number;
  timezone: string;
  weekday?: number;
  dayOfMonth?: number;
  month?: number;
}

export interface Schedule {
  id: string;
  status: 'active' | 'paused' | 'completed' | 'cancelled';
  name: string | null;
  /** English; for logs. Screens phrase `rule` with `useScheduleWords()`. */
  summary: string;
  /** Absent only from a payments service older than the Phase 0–7 audit. */
  rule?: ScheduleRule;
  asset: string;
  amount: string;
  recipient: { handle: string; displayName: string | null };
  startAt: string;
  endAt: string | null;
  maxOccurrences: number | null;
  occurrences: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  note: string | null;
  createdAt: string;
}

export interface ScheduleRun {
  occurrence: string;
  scheduledFor: string;
  status: string;
  attempts: number;
  paymentId: string | null;
  failureReason: string | null;
}

/** A fresh key per attempt, but stable across retries of the *same* attempt. */
export function newIdempotencyKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

const q = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : '';
};

export const payments = {
  // --- P2P ---------------------------------------------------------------------
  resolve: (handle: string) =>
    api.get<ResolvedRecipient>(`/payments/resolve${q({ handle })}`),

  send: (
    body: { to: string; asset: string; amount: string; note?: string; channel?: string },
    idempotencyKey: string,
    stepUpToken?: string,
  ) =>
    api.post<Payment>('/payments/p2p', body, true, {
      'idempotency-key': idempotencyKey,
      ...(stepUpToken ? { authorization: `Bearer ${stepUpToken}` } : {}),
    }),

  one: (id: string) => api.get<Payment>(`/payments/${id}`),

  /**
   * Send a received payment back. No idempotency key: the server derives one
   * from the payment id, so pressing twice replays the first refund rather than
   * making a second.
   */
  refund: (paymentId: string) => api.post<Payment>(`/payments/${paymentId}/refund`, {}),

  recents: () => api.get<Page<Counterparty>>('/payments/recents'),
  favorites: () => api.get<Page<Counterparty>>('/payments/favorites'),

  // --- Requests and splits -------------------------------------------------------
  /**
   * `from`, not `to` — a request asks money *from* people. Both endpoints named
   * the field that way from the start; this client called it `to` and every
   * submit on `/request` came back 400. It went unnoticed because the service
   * tests post the correct shape directly, which is exactly the bug a test
   * against your own API cannot see: it proves the server works, not that the
   * client and the server agree.
   */
  request: (
    body: { from: string[]; asset: string; amount: string; note?: string; expiresInDays?: number },
    idempotencyKey: string,
  ) => api.post<RequestItem>('/payments/request', body, true, { 'idempotency-key': idempotencyKey }),

  split: (
    body: {
      participants: Array<{ from: string; amount?: string; shares?: number }>;
      asset: string;
      total: string;
      method?: 'even' | 'custom' | 'shares';
      includeMe?: boolean;
      note?: string;
    },
    idempotencyKey: string,
  ) => api.post<RequestItem>('/payments/split', body, true, { 'idempotency-key': idempotencyKey }),

  requests: (params: { direction?: 'sent' | 'received'; limit?: number; cursor?: string } = {}) =>
    api.get<Page<RequestItem>>(`/payments/requests${q(params)}`),

  requestOne: (id: string) => api.get<RequestItem>(`/payments/requests/${id}`),
  payRequest: (id: string, stepUpToken?: string) =>
    api.post<Payment>(`/payments/requests/${id}/pay`, {}, true,
      stepUpToken ? { authorization: `Bearer ${stepUpToken}` } : undefined),
  declineRequest: (id: string) => api.post<RequestItem>(`/payments/requests/${id}/decline`, {}),
  cancelRequest: (id: string) => api.post<RequestItem>(`/payments/requests/${id}/cancel`, {}),
  remindRequest: (id: string) => api.post<RequestItem>(`/payments/requests/${id}/remind`, {}),

  // --- Links -----------------------------------------------------------------------
  createLink: (
    body: { asset: string; amount?: string; reusable?: boolean; title?: string; expiresInDays?: number },
    idempotencyKey: string,
  ) => api.post<PaymentLink>('/links', body, true, { 'idempotency-key': idempotencyKey }),

  links: (params: { limit?: number; cursor?: string } = {}) =>
    api.get<Page<PaymentLink>>(`/links${q(params)}`),
  link: (id: string) => api.get<PaymentLink>(`/links/${id}`),
  linkPayments: (id: string) =>
    api.get<Page<{ id: string; amount: string; asset: string; guest: boolean; payerName: string | null; createdAt: string }>>(
      `/links/${id}/payments`,
    ),
  cancelLink: (id: string) => api.del<PaymentLink>(`/links/${id}`),

  // --- Bank rails --------------------------------------------------------------------
  myIban: () => api.get<{ iban: string; title: string }>('/transfers/bank/my-iban'),
  titleFetch: (iban: string) =>
    api.post<{
      iban: string;
      formatted: string;
      title: string;
      /** `bankName`, not `bank`. */
      bankName: string;
      internal: boolean;
    }>('/transfers/bank/title-fetch', { iban }),
  bankQuote: (asset: string, amount: string) =>
    api.get<BankQuote>(`/transfers/bank/quote${q({ asset, amount })}`),
  sendBank: (
    body: {
      iban: string;
      asset: string;
      amount: string;
      rail: 'instant' | 'wire';
      /** Free-text reference shown on the statement. Called `reference` here
       *  until it turned out the API has always called it `note`. */
      note?: string;
      /** The beneficiary name the sender was shown and accepted. Sending it
       *  back is what lets the service refuse a transfer whose title changed
       *  between the check and the confirmation. */
      confirmedTitle?: string;
    },
    idempotencyKey: string,
    stepUpToken?: string,
  ) =>
    api.post<Transfer>('/transfers/bank', body, true, {
      'idempotency-key': idempotencyKey,
      ...(stepUpToken ? { authorization: `Bearer ${stepUpToken}` } : {}),
    }),
  /** Cancel a transfer the rail has not accepted yet. Only `initiated` qualifies. */
  cancelTransfer: (id: string) => api.post<Transfer>(`/transfers/${id}/cancel`, {}),
  transfers: (params: { limit?: number; cursor?: string } = {}) =>
    api.get<Page<Transfer>>(`/transfers${q(params)}`),
  transfer: (id: string) => api.get<Transfer>(`/transfers/${id}`),

  // --- Scheduled -----------------------------------------------------------------------
  createSchedule: (body: Record<string, unknown>, idempotencyKey: string, stepUpToken?: string) =>
    api.post<Schedule>('/scheduled', body, true, {
      'idempotency-key': idempotencyKey,
      ...(stepUpToken ? { authorization: `Bearer ${stepUpToken}` } : {}),
    }),
  schedules: (params: { limit?: number; cursor?: string } = {}) =>
    api.get<Page<Schedule>>(`/scheduled${q(params)}`),
  schedule: (id: string) => api.get<Schedule>(`/scheduled/${id}`),
  scheduleRuns: (id: string) => api.get<Page<ScheduleRun>>(`/scheduled/${id}/runs`),
  updateSchedule: (id: string, body: Record<string, unknown>) =>
    api.patch<Schedule>(`/scheduled/${id}`, body),
  cancelSchedule: (id: string) => api.del<Schedule>(`/scheduled/${id}`),

  // --- Activity -------------------------------------------------------------------------
  activity: (params: { limit?: number; cursor?: string } = {}) =>
    api.get<Page<ActivityItem>>(`/activity${q(params)}`),
  activityOne: (id: string) => api.get<ActivityItem>(`/activity/${id}`),
  /** The export is a file download, so it bypasses the JSON client. */
  exportUrl: () => '/api/v1/activity/export',
  statementUrl: () => '/api/v1/activity/statement',
  /**
   * Path *without* the `/api/v1` prefix, for `fetchDocument`, which adds it.
   *
   * The old `receiptUrl` returned a full path meant for a bare `fetch` — which
   * is how the receipt download ended up sending no auth header at all.
   */
  receiptPath: (id: string) => `/activity/${id}/receipt`,
};
