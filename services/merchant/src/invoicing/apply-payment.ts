import { and, eq } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import type { Executor } from '../db/executor.js';
import { customers, invoiceActivity, invoicePayments, invoices, payments, type KeyMode } from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { recordMerchantEvent } from '../acquiring/events.js';
import { enqueueEvent } from '../events/outbox.js';
import { major, owed } from './money.js';

export interface InvoicePaymentInput {
  invoiceId: string;
  paymentId: string;
  amountMinor: bigint;
  merchant: MerchantRow;
  mode: KeyMode;
  scale: number;
  now: Date;
}

/**
 * Puts a successful payment against the invoice it was for — called by the
 * acquiring engine **inside the payment's own transaction**, so an invoice is
 * paid exactly when its money has moved, and never one without the other.
 *
 * ## Applied once
 *
 * The `invoice_payments` row is written first, keyed on the payment; a second
 * call for the same payment (the reconciliation job and a page load racing to
 * finish it) inserts nothing and changes nothing.
 *
 * ## The money always counts
 *
 * By the time this runs the customer has paid. So the payment is recorded
 * whatever state the invoice is in: a payment that lands after the invoice was
 * paid by another tab, or after it was voided, still adds to `amount_paid`, and
 * the business sees an overpayment to refund rather than money that vanished.
 * Refusing it here could only roll back a payment that already moved money.
 */
export async function applyInvoicePayment(tx: Executor, input: InvoicePaymentInput): Promise<void> {
  const inserted = await tx
    .insert(invoicePayments)
    .values({
      invoiceId: input.invoiceId,
      kind: 'finfusion',
      paymentId: input.paymentId,
      amountMinor: input.amountMinor.toString(),
      paidAt: input.now,
    })
    .onConflictDoNothing()
    .returning({ id: invoicePayments.id });
  if (inserted.length === 0) return;

  const [inv] = await tx
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.merchantId, input.merchant.id), eq(invoices.mode, input.mode)))
    .for('update');
  if (!inv) return;

  const total = BigInt(inv.totalMinor);
  const paid = BigInt(inv.amountPaidMinor) + input.amountMinor;
  const payable = inv.status === 'open' || inv.status === 'partially_paid';
  const status = payable ? (paid >= total ? 'paid' : 'partially_paid') : inv.status;
  const becamePaid = status === 'paid' && inv.status !== 'paid';

  const [after] = await tx
    .update(invoices)
    .set({
      amountPaidMinor: paid.toString(),
      status,
      paidAt: becamePaid ? input.now : inv.paidAt,
      updatedAt: input.now,
    })
    .where(eq(invoices.id, inv.id))
    .returning();
  await tx.update(payments).set({ invoiceId: inv.id }).where(eq(payments.id, input.paymentId));

  const { amountDueMinor, overpaidMinor } = owed(total, paid);
  await tx.insert(invoiceActivity).values({
    invoiceId: inv.id,
    type: payable ? (becamePaid ? 'paid' : 'partially_paid') : 'payment_after_close',
    detail: {
      paymentId: input.paymentId,
      amount: major(input.amountMinor, input.scale),
      amountDue: major(amountDueMinor, input.scale),
      ...(overpaidMinor > 0n ? { overpaid: major(overpaidMinor, input.scale) } : {}),
    },
    actorKind: 'customer',
    actorId: null,
    createdAt: input.now,
  });

  const data = {
    id: inv.id,
    number: inv.number,
    status,
    asset: inv.asset,
    total: major(total, input.scale),
    amountPaid: major(paid, input.scale),
    amountDue: major(amountDueMinor, input.scale),
    payment: { id: input.paymentId, amount: major(input.amountMinor, input.scale) },
  };
  await recordMerchantEvent(tx, { merchantId: inv.merchantId, mode: inv.mode, type: 'invoice.payment_succeeded', objectId: inv.id, data });
  if (becamePaid) {
    await recordMerchantEvent(tx, { merchantId: inv.merchantId, mode: inv.mode, type: 'invoice.paid', objectId: inv.id, data });
  }

  // The bus is live-only (ADR-014 §7), and speaks only of an invoice that is
  // actually being paid — a payment after a void is the business's to sort out.
  if (inv.mode === 'live' && (status === 'paid' || status === 'partially_paid') && after) {
    const [customer] = await tx.select({ userId: customers.userId }).from(customers).where(eq(customers.id, inv.customerId));
    await enqueueEvent(tx, Topics.invoice.paid, inv.id, {
      invoiceId: inv.id,
      merchantId: inv.merchantId,
      merchantName: input.merchant.displayName,
      ownerUserId: input.merchant.ownerUserId,
      number: inv.number!,
      paymentId: input.paymentId,
      customerId: inv.customerId,
      customerUserId: customer?.userId ?? null,
      asset: inv.asset,
      amount: major(input.amountMinor, input.scale),
      total: major(total, input.scale),
      amountDue: major(amountDueMinor, input.scale),
      status,
    });
  }
}
