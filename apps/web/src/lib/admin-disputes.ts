import { api, fetchDocument } from './api';
import type { Dispute, DisputeState, DisputeThreadItem } from './merchant-api';

/**
 * The platform reviewer's side of disputes (admin #27, P6.12) — the merchant
 * service's `/admin/disputes` routes.
 *
 * Only live disputes are here: a test-mode dispute is the business's sandbox,
 * decided by its own *Decide (test)*. Every route checks that the caller is a
 * reviewer (`PLATFORM_REVIEWER_IDS`, until M13 makes it a role) and **is not a
 * party to the dispute** — not its customer, not anyone on the business's
 * team — so opening one you are a party to answers 403 `party_to_dispute`, and
 * the screen says so rather than showing an error.
 */

export interface PlatformDispute extends Dispute {
  merchant: { id: string; name: string };
  customerUserId: string | null;
  chargebackId: string | null;
}

export interface PlatformDisputeDetail extends PlatformDispute {
  payment: {
    id: string;
    amount: string;
    method: 'wallet' | 'card';
    description: string | null;
    orderReference: string | null;
    paidAt: string | null;
    card: { last4: string; scheme: string } | null;
  };
  thread: DisputeThreadItem[];
  actions: Array<'respond' | 'decide'>;
}

/** The queue's tabs, in the order a reviewer works them. `review` is the default: submitted, waiting on a decision. */
export const ADMIN_DISPUTE_TABS: readonly DisputeState[] = ['review', 'evidence', 'open', 'won', 'lost', 'withdrawn'];

export interface Page<T> {
  data: T[];
  meta: { nextCursor: string | null; hasMore: boolean };
}

export const adminDisputes = {
  queue: (state: DisputeState, cursor?: string | null) =>
    api.get<Page<PlatformDispute>>(`/admin/disputes?state=${state}&limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
  get: (id: string) => api.get<PlatformDisputeDetail>(`/admin/disputes/${id}`),
  message: (id: string, message: string) => api.post<PlatformDisputeDetail>(`/admin/disputes/${id}/messages`, { message }),
  /** From the business's side, as the service names it: `won` keeps the payment, `lost` repays the customer. */
  decide: (id: string, outcome: 'won' | 'lost', note: string) =>
    api.post<PlatformDisputeDetail>(`/admin/disputes/${id}/decide`, { outcome, ...(note.trim() ? { note: note.trim() } : {}) }),
  file: (id: string, itemId: string) => fetchDocument(`/admin/disputes/${id}/files/${itemId}`),
};
