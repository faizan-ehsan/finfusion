import type {
  customers,
  invoiceActivity,
  invoiceItems,
  invoicePayments,
  invoices,
  invoiceTemplates,
} from '../db/schema.js';
import { formatQuantity, formatTaxRate, major, owed } from './money.js';

export type InvoiceRow = typeof invoices.$inferSelect;
export type ItemRow = typeof invoiceItems.$inferSelect;
export type InvoicePaymentRow = typeof invoicePayments.$inferSelect;
export type ActivityRow = typeof invoiceActivity.$inferSelect;
export type TemplateRow = typeof invoiceTemplates.$inferSelect;
type CustomerRow = typeof customers.$inferSelect;

/**
 * Reminders go out this many days from the due date: three days before, on the
 * day, three days after, a week after. On the sandbox clock, like every other
 * date the service computes (ADR-014 §6).
 */
export const REMINDER_OFFSETS_DAYS = [-3, 0, 3, 7] as const;

/** When the next scheduled reminder falls, given what has been sent — or null when none is left. */
export function nextReminder(
  inv: Pick<InvoiceRow, 'autoReminders' | 'sentAt' | 'status' | 'remindersSent' | 'dueAt'>,
  dayMs: number,
): Date | null {
  if (!inv.autoReminders || !inv.sentAt || (inv.status !== 'open' && inv.status !== 'partially_paid')) return null;
  for (const offset of REMINDER_OFFSETS_DAYS) {
    if (inv.remindersSent.includes(offset)) continue;
    const at = new Date(inv.dueAt.getTime() + offset * dayMs);
    if (at > inv.sentAt) return at;
  }
  return null;
}

export function isOverdue(inv: InvoiceRow, now: Date): boolean {
  return (inv.status === 'open' || inv.status === 'partially_paid') && inv.dueAt < now;
}

export function itemView(i: ItemRow, scale: number) {
  const subtotal = BigInt(i.subtotalMinor);
  const tax = BigInt(i.taxMinor);
  return {
    id: i.id,
    description: i.description,
    quantity: formatQuantity(BigInt(i.quantityMilli)),
    unitAmount: major(i.unitAmountMinor, scale),
    taxRate: formatTaxRate(i.taxRateBps),
    subtotal: major(subtotal, scale),
    tax: major(tax, scale),
    total: major(subtotal + tax, scale),
  };
}

export function invoicePaymentView(p: InvoicePaymentRow, scale: number, refundedMinor?: string | null) {
  return {
    id: p.id,
    kind: p.kind,
    paymentId: p.paymentId,
    amount: major(p.amountMinor, scale),
    /** For a FinFusion payment, how much of it has since been refunded. The invoice's status is not changed by a refund. */
    refunded: refundedMinor ? major(refundedMinor, scale) : null,
    method: p.kind === 'finfusion' ? 'finfusion' : p.method,
    reference: p.reference,
    note: p.note,
    paidAt: p.paidAt.toISOString(),
  };
}

export function activityView(a: ActivityRow) {
  return {
    id: a.id,
    type: a.type,
    detail: a.detail,
    actor: { kind: a.actorKind, id: a.actorKind === 'customer' ? null : a.actorId },
    at: a.createdAt.toISOString(),
  };
}

export interface ViewContext {
  webUrl: string;
  now: Date;
  dayMs: number;
}

/** The invoice as the business sees it. */
export function invoiceView(inv: InvoiceRow, items: ItemRow[], customer: CustomerRow | null, scale: number, ctx: ViewContext) {
  const total = BigInt(inv.totalMinor);
  const paid = BigInt(inv.amountPaidMinor);
  const { amountDueMinor, overpaidMinor } = owed(total, paid);
  const next = nextReminder(inv, ctx.dayMs);
  return {
    id: inv.id,
    object: 'invoice' as const,
    mode: inv.mode,
    number: inv.number,
    status: inv.status,
    overdue: isOverdue(inv, ctx.now),
    customer: customer
      ? {
          id: customer.id,
          name: customer.name,
          email: customer.email,
          finfusionAccount: customer.userId !== null,
        }
      : { id: inv.customerId, name: inv.billToName, email: inv.billToEmail, finfusionAccount: false },
    asset: inv.asset,
    items: [...items].sort((a, b) => a.position - b.position).map((i) => itemView(i, scale)),
    subtotal: major(inv.subtotalMinor, scale),
    tax: major(inv.taxMinor, scale),
    taxLabel: inv.taxLabel ?? 'Tax',
    total: major(total, scale),
    amountPaid: major(paid, scale),
    amountDue: major(amountDueMinor, scale),
    /** Paid beyond the total — only possible when two payments raced. Refund the difference. */
    overpaid: overpaidMinor > 0n ? major(overpaidMinor, scale) : null,
    allowPartial: inv.allowPartial,
    autoReminders: inv.autoReminders,
    merchantTaxId: inv.merchantTaxId,
    notes: inv.notes,
    footer: inv.footer,
    dueAt: inv.dueAt.toISOString(),
    sentAt: inv.sentAt?.toISOString() ?? null,
    viewedAt: inv.viewedAt?.toISOString() ?? null,
    paidAt: inv.paidAt?.toISOString() ?? null,
    voidedAt: inv.voidedAt?.toISOString() ?? null,
    voidReason: inv.voidReason,
    remindersSent: inv.remindersSent.length,
    lastReminderAt: inv.lastReminderAt?.toISOString() ?? null,
    nextReminderAt: next?.toISOString() ?? null,
    /** The page the customer pays on. Exists once the invoice is sent. */
    url: inv.publicToken ? `${ctx.webUrl}/invoice/${inv.publicToken}` : null,
    templateId: inv.templateId,
    createdAt: inv.createdAt.toISOString(),
    updatedAt: inv.updatedAt.toISOString(),
  };
}

export function templateView(t: TemplateRow) {
  return {
    id: t.id,
    object: 'invoice_template' as const,
    name: t.name,
    asset: t.asset,
    items: t.items,
    notes: t.notes,
    footer: t.footer,
    taxLabel: t.taxLabel,
    merchantTaxId: t.merchantTaxId,
    dueInDays: t.dueInDays,
    allowPartial: t.allowPartial,
    autoReminders: t.autoReminders,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}
