import { ApiError } from './api';
import type { MessageKey } from './i18n';

/**
 * Refusals the merchant service explains with a stable code (`details[].issue`)
 * that the portal says in the reader's language (P6.11). Before this, every
 * refusal read "That was refused:" followed by the service's English sentence —
 * inside an Urdu page. A code not listed keeps that form: the service's words are
 * better than a vague translation. Field-format codes (`malformed`, `required`,
 * …) are not here; the forms check those before sending. `portal-errors.spec.ts`
 * holds every code to one the service actually sends.
 */
export const PORTAL_FAILURE_CODES = [
  'live_not_enabled',
  'test_mode_only',
  'merchant_inactive',
  'already_sent',
  'not_draft',
  'is_draft',
  'has_payments',
  'not_owed',
  'not_manual',
  'void',
  'reminder_cooldown',
  'plan_in_use',
  'plan_archived',
  'currency_mismatch',
  'past_due',
  'not_running',
  'not_started',
  'nothing_due',
  'subscription_ended',
  'charge_in_progress',
  'mandate_revoked',
  'mandate_customer_mismatch',
  'payment_disputed',
  'fully_refunded',
  'exceeds_refundable',
  'refund_in_flight',
  'insufficient_balance',
  'card_refund_refused',
  'ledger_rejected',
  'payment_not_succeeded',
  'exceeds_withdrawable',
  'not_awaiting_response',
  'no_evidence',
  'resolved',
  'stale',
  'freeze_pending',
  'too_large',
  'unsupported_type',
  'too_many_files',
  'too_many_notes',
  'fixed_and_range',
  'static_qr_open_amount',
  'pos_only',
  'button_inactive',
] as const;

export function describeError(e: unknown): { key: MessageKey; words: string | null } {
  if (e instanceof ApiError) {
    if (e.code === 'step_up_required') return { key: 'm.err.stepUp', words: null };
    if (e.code === 'kyb_required') return { key: 'm.err.kyb', words: null };
    const known = e.details?.find((d) => (PORTAL_FAILURE_CODES as readonly string[]).includes(d.issue))?.issue;
    if (known) return { key: `m.fail.${known}` as MessageKey, words: null };
    if (e.status === 403) return { key: 'm.err.forbidden', words: e.message };
    if (e.status === 404) return { key: 'm.err.notFound', words: null };
    if (e.status === 429) return { key: 'm.err.slowDown', words: null };
    if (e.status >= 500) return { key: 'm.err.server', words: null };
    return { key: 'm.err.refused', words: e.message };
  }
  if (e instanceof TypeError) return { key: 'm.err.network', words: null };
  return { key: 'm.err.server', words: null };
}
