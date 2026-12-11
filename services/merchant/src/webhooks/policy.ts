import { DomainError, ErrorCode } from '@finfusion/dto';
import type { KeyMode } from '../db/schema.js';
import { MERCHANT_EVENT_TYPES, type MerchantEventType } from '../acquiring/events.js';
import { isPrivateAddress } from './transport.js';

/**
 * The rules a webhook endpoint lives by — what it may subscribe to, where it may
 * point, and when a failed delivery is tried again. Pure, so each is tested on
 * its own and the portal can show the same numbers the dispatcher uses.
 */

// --- What an endpoint can subscribe to ---------------------------------------------

/** `*` is every type, including types added after the endpoint was created. */
export const ALL_EVENTS = '*';

/** The event picker's words for each type. A type without one is a compile error. */
export const EVENT_TYPE_DESCRIPTIONS: Record<MerchantEventType, string> = {
  'checkout.session.completed': 'A customer finished paying on a hosted checkout.',
  'checkout.session.expired': 'A checkout reached its expiry without being paid.',
  'payment.succeeded': 'A payment went through — fulfil the order on this one.',
  'payment.failed': 'A payment attempt was declined or could not be completed.',
  'payment.requires_action': 'A card payment is waiting on the customer’s 3-D Secure check.',
  'refund.succeeded': 'A refund reached the customer.',
  'refund.failed': 'A refund could not be made; the payment is unchanged.',
  'order.fulfilled': 'An order was marked fulfilled.',
  'customer.created': 'A customer record was created.',
  'mandate.created': 'A customer saved a payment method with you.',
  'mandate.revoked': 'A customer, or you, stopped a saved payment method.',
  'invoice.sent': 'An invoice was sent to its customer and can now be paid.',
  'invoice.payment_succeeded': 'A payment was made against an invoice — in full or in part.',
  'invoice.paid': 'An invoice is paid in full.',
  'invoice.overdue': 'An invoice passed its due date with money still owed.',
  'invoice.voided': 'An invoice was voided and can no longer be paid.',
  'plan.created': 'A subscription plan was created.',
  'plan.updated': 'A plan was renamed, re-priced for new subscribers, archived or restored.',
  'subscription.created': 'A subscription was created and is waiting for the customer to start it.',
  'subscription.activated': 'A customer started a subscription — its trial, or its first paid period.',
  'subscription.updated': 'A subscription changed: plan, quantity, payment method, or a cancellation scheduled or withdrawn.',
  'subscription.trial_will_end': 'A trial ends in three days; the customer has been told what will be charged.',
  'subscription.charged': 'A subscription period (or a prorated plan change) was paid.',
  'subscription.payment_failed': 'A subscription charge failed; the event says when it will be tried again, or that it will not.',
  'subscription.canceled': 'A subscription ended — cancelled, unpaid after its last retry, or never started.',
  'settlement.completed': 'A settlement run moved payments past T+2, and reserves past 90 days, into your available balance.',
  'withdrawal.succeeded': 'Money was withdrawn from your available balance to the owner’s FinFusion wallet.',
  'withdrawal.failed': 'A withdrawal could not be made; your balance is unchanged.',
  'dispute.opened': 'A customer disputed a payment, or their card issuer charged it back; the amount is frozen until it is decided.',
  'dispute.updated': 'A dispute moved on: a message or evidence was added, or it was submitted for review.',
  'dispute.resolved': 'A dispute was decided — won, lost, or withdrawn by the customer — and the frozen money released or repaid.',
};

/** The test ping's type. Never in the event log, never subscribable. */
export const TEST_EVENT_TYPE = 'webhook.test';

export function checkSubscribedEvents(raw: readonly string[]): string[] {
  const unique = [...new Set(raw.map((e) => e.trim()))];
  if (unique.length === 0) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Choose at least one event, or * for every event', [
      { field: 'events', issue: 'empty' },
    ]);
  }
  if (unique.includes(ALL_EVENTS)) return [ALL_EVENTS];
  const unknown = unique.filter((e) => !(MERCHANT_EVENT_TYPES as readonly string[]).includes(e));
  if (unknown.length) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown event type: ${unknown.join(', ')}`, [
      { field: 'events', issue: 'unknown_type' },
    ]);
  }
  return unique.sort();
}

export function subscribes(events: readonly string[], type: string): boolean {
  return events.includes(ALL_EVENTS) || events.includes(type);
}

// --- Where an endpoint may point ------------------------------------------------------

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * A webhook URL. `https` always in live mode; plain `http` only to this machine,
 * only in test mode, and only where the sandbox allows local targets — the same
 * rule as a checkout's `successUrl`, plus the SSRF one: with local targets off,
 * an address on a private network is refused here, and again by the transport
 * at the moment it connects (`transport.ts`), which is the check that counts.
 */
export function checkWebhookUrl(raw: unknown, mode: KeyMode, allowLocal: boolean): string {
  const bad = (message: string, issue: string): never => {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, message, [{ field: 'url', issue }]);
  };
  if (typeof raw !== 'string' || raw.length < 10 || raw.length > 2_048) return bad('url must be a URL', 'malformed');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return bad('url must be a URL', 'malformed');
  }
  if (url.username || url.password) return bad('url must not contain credentials', 'credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const local = LOCAL_HOSTS.has(host);

  if (url.protocol === 'http:') {
    if (!(mode === 'test' && local && allowLocal)) {
      return bad(
        mode === 'live'
          ? 'A live webhook endpoint must use https'
          : 'A webhook endpoint must use https (http is allowed for localhost in the sandbox)',
        'insecure_url',
      );
    }
  } else if (url.protocol !== 'https:') {
    return bad('url must be https', 'insecure_url');
  }
  if (!allowLocal && (local || isPrivateAddress(host) || host.endsWith('.local') || host.endsWith('.internal'))) {
    return bad('Webhooks are only sent to public addresses', 'private_address');
  }
  url.hash = '';
  return url.toString();
}

// --- When a failed delivery is tried again ---------------------------------------------

/**
 * Seconds to wait after each failed attempt, in real time: 1 min, 5 min, 30 min,
 * 2 h, 6 h, 12 h, 24 h. Eight attempts across about 45 hours, then the delivery
 * is dead-lettered — long enough to ride out a weekend deploy, short enough that
 * a `payment.succeeded` is not still arriving the following week.
 */
export const RETRY_DELAYS_SECONDS = [60, 300, 1_800, 7_200, 21_600, 43_200, 86_400] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;

/** No retry is scheduled sooner than this, however fast the sandbox clock runs. */
export const MIN_RETRY_MS = 1_000;

/**
 * When to try again after attempt `attempt` failed, or null when that was the
 * last. Scaled by the sandbox day (ADR-014 §6): with a 60-second day the whole
 * schedule takes about two minutes, so a demo can watch a delivery retry and
 * dead-letter in one sitting. ±10% jitter, so a receiver that comes back up is
 * not hit by every queued delivery in the same second.
 */
export function retryDelayMs(attempt: number, dayLengthSeconds: number, random: () => number = Math.random): number | null {
  if (attempt < 1 || attempt >= MAX_ATTEMPTS) return null;
  const base = RETRY_DELAYS_SECONDS[attempt - 1] * 1000 * (dayLengthSeconds / 86_400);
  const jittered = base * (0.9 + random() * 0.2);
  return Math.max(MIN_RETRY_MS, Math.round(jittered));
}

/** How long a claimed delivery is held before another tick may take it — longer than any request. */
export const CLAIM_LEASE_MS = 60_000;
/** One request's whole budget: connect, send, and read the first kilobyte back. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** Endpoints per business per mode — Stripe's number, and plenty. */
export const MAX_ENDPOINTS = 16;
/** Deliveries in a final state are kept this long, then swept with their attempts. */
export const RETENTION_DAYS = 30;
/** How long the previous secret keeps signing after a rotation, unless the caller says otherwise. */
export const DEFAULT_ROTATION_GRACE_HOURS = 24;
