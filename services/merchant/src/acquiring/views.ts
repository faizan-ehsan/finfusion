import type { orders, payments, refunds } from '../db/schema.js';
import { lineItemsView, major } from './common.js';

export type PaymentRow = typeof payments.$inferSelect;
export type RefundRow = typeof refunds.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;

/**
 * A payment as a merchant sees it — portal and server API alike. Amounts in
 * major units as strings (ADR-006); never the customer's FinFusion account id,
 * which is theirs and not the merchant's to hold.
 */
export function paymentView(p: PaymentRow, scale: number) {
  const refunded = BigInt(p.refundedMinor);
  return {
    id: p.id,
    object: 'payment' as const,
    mode: p.mode,
    status: p.status,
    method: p.method,
    source: p.source,
    initiatedBy: p.initiatedBy,
    asset: p.asset,
    amount: major(p.amountMinor, scale)!,
    fee: major(p.feeMinor, scale)!,
    reserve: major(p.reserveMinor, scale)!,
    net: major(p.netMinor, scale)!,
    refunded: major(refunded, scale)!,
    /** P6.8: what lost disputes returned to the customer — gone from the payment as a refund would be. */
    disputed: major(p.disputedMinor, scale)!,
    refundable: major(p.status === 'succeeded' ? clampZero(BigInt(p.amountMinor) - refunded - BigInt(p.disputedMinor)) : 0n, scale)!,
    refundStatus: refunded === 0n ? 'none' : refunded === BigInt(p.amountMinor) ? 'full' : 'partial',
    description: p.description,
    orderReference: p.orderReference,
    metadata: p.metadata,
    customerId: p.customerId,
    sessionId: p.sessionId,
    mandateId: p.mandateId,
    card: p.method === 'card' && p.cardLast4 ? { last4: p.cardLast4, scheme: p.cardScheme, threeDs: p.threeDs } : null,
    failure: p.failureCode ? { code: p.failureCode, message: p.failureMessage } : null,
    settleAfter: p.settleAfter?.toISOString() ?? null,
    reserveReleaseAfter: p.reserveReleaseAfter?.toISOString() ?? null,
    settledAt: p.settledAt?.toISOString() ?? null,
    /** P6.7: the run that settled it, and the one that released its reserve — each a line on a statement. */
    settlementId: p.settlementId,
    reserveReleasedAt: p.reserveReleasedAt?.toISOString() ?? null,
    reserveReleaseId: p.reserveReleaseId,
    createdAt: p.createdAt.toISOString(),
    succeededAt: p.succeededAt?.toISOString() ?? null,
  };
}

export type PaymentView = ReturnType<typeof paymentView>;

function clampZero(v: bigint): bigint {
  return v > 0n ? v : 0n;
}

export function refundView(r: RefundRow, scale: number, asset: string) {
  return {
    id: r.id,
    object: 'refund' as const,
    mode: r.mode,
    paymentId: r.paymentId,
    /** The payment's currency — a refund list mixes them (P6.10: the portal's refunds table). */
    asset,
    status: r.status,
    amount: major(r.amountMinor, scale)!,
    /** ADR-014 §2: the share of the fee that came back with it. */
    feeReturned: major(r.feeBackMinor, scale)!,
    drawnFrom: {
      reserve: major(r.fromReserveMinor, scale)!,
      pending: major(r.fromPendingMinor, scale)!,
      settled: major(r.fromSettledMinor, scale)!,
    },
    reason: r.reason,
    failure: r.failureCode ? { code: r.failureCode, message: r.failureMessage } : null,
    createdAt: r.createdAt.toISOString(),
    succeededAt: r.succeededAt?.toISOString() ?? null,
  };
}

export function orderView(o: OrderRow, scale: number) {
  return {
    id: o.id,
    object: 'order' as const,
    mode: o.mode,
    reference: o.reference,
    paymentId: o.paymentId,
    sessionId: o.sessionId,
    customerId: o.customerId,
    asset: o.asset,
    amount: major(o.amountMinor, scale)!,
    lineItems: lineItemsView(o.lineItems, scale),
    fulfillmentStatus: o.fulfillmentStatus,
    fulfilledAt: o.fulfilledAt?.toISOString() ?? null,
    notes: o.notes,
    createdAt: o.createdAt.toISOString(),
  };
}

/** What the paying customer sees of an attempt on the hosted page. */
export function attemptView(p: PaymentRow) {
  return {
    id: p.id,
    status: p.status,
    method: p.method,
    card: p.cardLast4 ? { last4: p.cardLast4, scheme: p.cardScheme } : null,
    failure: p.failureCode ? { code: p.failureCode, message: p.failureMessage } : null,
    createdAt: p.createdAt.toISOString(),
  };
}
