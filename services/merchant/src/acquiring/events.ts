import type { Executor } from '../db/executor.js';
import { merchantEvents, type KeyMode } from '../db/schema.js';

/**
 * Everything a merchant's integration can be told about — the types that land
 * in the event log and that the webhook dispatcher (P6.4) delivers. Listed so
 * a typo is a compile error rather than an event no endpoint ever subscribes to.
 */
export const MERCHANT_EVENT_TYPES = [
  'checkout.session.completed',
  'checkout.session.expired',
  'payment.succeeded',
  'payment.failed',
  'payment.requires_action',
  'refund.succeeded',
  'refund.failed',
  'order.fulfilled',
  'customer.created',
  'mandate.created',
  'mandate.revoked',
  // P6.5 — invoicing.
  'invoice.sent',
  'invoice.payment_succeeded',
  'invoice.paid',
  'invoice.overdue',
  'invoice.voided',
  // P6.6 — subscriptions.
  'plan.created',
  'plan.updated',
  'subscription.created',
  'subscription.activated',
  'subscription.updated',
  'subscription.trial_will_end',
  'subscription.charged',
  'subscription.payment_failed',
  'subscription.canceled',
  // P6.7 — settlement and the balance.
  'settlement.completed',
  'withdrawal.succeeded',
  'withdrawal.failed',
  // P6.8 — disputes.
  'dispute.opened',
  'dispute.updated',
  'dispute.resolved',
] as const;
export type MerchantEventType = (typeof MERCHANT_EVENT_TYPES)[number];

type EventRow = typeof merchantEvents.$inferSelect;

/**
 * An event as a merchant's integration sees it — the shape of `GET /events`
 * **and** the body of the webhook that delivers it. One function, so a receiver
 * that parses a webhook can parse a polled event with the same code.
 */
export function eventView(e: EventRow) {
  return {
    id: e.id,
    object: 'event' as const,
    type: e.type,
    mode: e.mode,
    objectId: e.objectId,
    data: e.data,
    /** Doc 12 §7's `created`: unix seconds, as the webhook body names it. */
    created: Math.floor(e.createdAt.getTime() / 1000),
    createdAt: e.createdAt.toISOString(),
  };
}

/**
 * Appends to the merchant's event log in the caller's transaction, so an event
 * exists exactly when the change it describes committed — test mode included,
 * because an integration has to be testable end to end.
 */
export async function recordMerchantEvent(
  tx: Executor,
  input: { merchantId: string; mode: KeyMode; type: MerchantEventType; objectId: string; data: Record<string, unknown> },
): Promise<void> {
  await tx.insert(merchantEvents).values({
    merchantId: input.merchantId,
    mode: input.mode,
    type: input.type,
    objectId: input.objectId,
    data: input.data,
  });
}
