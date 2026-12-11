import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, ilike, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { DB, type MerchantDb } from '../db/db.module.js';
import type { Executor } from '../db/executor.js';
import {
  checkoutSessions,
  customers,
  invoiceActivity,
  invoiceItems,
  invoicePayments,
  invoices,
  invoiceSequences,
  invoiceTemplates,
  merchants,
  MANUAL_PAYMENT_METHODS,
  payments,
  type InvoiceStatus,
  type KeyMode,
  type TemplateItem,
} from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { loadMerchantEnv } from '../config/env.js';
import { randomBase62 } from '../crypto/secrets.js';
import { enqueueEvent } from '../events/outbox.js';
import { CustomersService } from '../acquiring/customers.service.js';
import { CheckoutSessionsService } from '../acquiring/sessions.service.js';
import { CheckoutSettingsService } from '../acquiring/settings.service.js';
import { SandboxClock } from '../acquiring/sandbox-clock.js';
import { brand } from '../acquiring/links.service.js';
import { minimumCharge } from '../acquiring/pricing.js';
import { recordMerchantEvent } from '../acquiring/events.js';
import { isUniqueViolation, isUuid, keysetOrder, keysetPage, keysetWhere, parseAmount, where } from '../acquiring/common.js';
import { major, owed, parseLines, totals, type Line } from './money.js';
import {
  activityView,
  invoicePaymentView,
  invoiceView,
  isOverdue,
  nextReminder,
  REMINDER_OFFSETS_DAYS,
  templateView,
  type InvoiceRow,
  type ItemRow,
} from './views.js';
import { renderInvoicePdf } from './invoice-pdf.js';

export type InvoiceActor = { kind: 'user' | 'api_key'; id: string };

/** A manual reminder at most this often, so a stuck button cannot spam a customer. */
export const REMINDER_COOLDOWN_MS = 10 * 60_000;
/** Due in this many days when neither the request nor a template says. */
export const DEFAULT_DUE_DAYS = 14;

export interface InvoiceInput {
  customerId?: unknown;
  customer?: { email?: unknown; name?: unknown; tag?: unknown } | null;
  templateId?: unknown;
  asset?: unknown;
  items?: unknown;
  dueDate?: unknown;
  dueInDays?: unknown;
  notes?: unknown;
  footer?: unknown;
  taxLabel?: unknown;
  merchantTaxId?: unknown;
  allowPartial?: unknown;
  autoReminders?: unknown;
}

export interface TemplateInput {
  name?: unknown;
  asset?: unknown;
  items?: unknown;
  notes?: unknown;
  footer?: unknown;
  taxLabel?: unknown;
  merchantTaxId?: unknown;
  dueInDays?: unknown;
  allowPartial?: unknown;
  autoReminders?: unknown;
}

export interface ManualPaymentInput {
  amount?: unknown;
  method?: unknown;
  reference?: unknown;
  note?: unknown;
  paidAt?: unknown;
}

function bad(field: string, message: string, issue = 'malformed'): never {
  throw new DomainError(ErrorCode.VALIDATION_ERROR, message, [{ field, issue }]);
}

function optionalText(raw: unknown, field: string, max: number): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.trim().length > max) return bad(field, `${field} must be at most ${max} characters`);
  return raw.trim() || null;
}

function optionalBool(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'boolean') return bad(field, `${field} must be true or false`);
  return raw;
}

function dueDays(raw: unknown, field = 'dueInDays'): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 365) return bad(field, `${field} must be a whole number of days from 0 to 365`);
  return raw;
}

/**
 * Invoices (screens #15–#18, P06 §invoicing): drafts, lines with tax, sending,
 * partial payments, reminders, voiding, the PDF, and reusable templates — plus
 * the customer's side, a hosted invoice they open from a link and pay through
 * an ordinary checkout.
 *
 * Access is checked by the controllers (portal permission or API-key
 * permission); every method here is scoped by merchant **and mode**, so an id
 * from another business, or from the other mode, is a 404.
 */
@Injectable()
export class InvoicesService {
  private readonly env = loadMerchantEnv();

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly customersSvc: CustomersService,
    private readonly sessions: CheckoutSessionsService,
    private readonly settings: CheckoutSettingsService,
    private readonly clock: SandboxClock,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private get dayMs() {
    return this.clock.dayLengthSeconds * 1000;
  }

  // --- Reading ---------------------------------------------------------------------------

  async list(
    merchantId: string,
    mode: KeyMode,
    q: { status?: string; customerId?: string; search?: string; limit?: string; cursor?: string },
  ) {
    const limit = parseLimit(q.limit);
    const now = new Date();
    const search = q.search?.trim().slice(0, 80);
    const statusFilter = (() => {
      switch (q.status) {
        case undefined:
        case '':
          return undefined;
        case 'overdue':
          return and(inArray(invoices.status, ['open', 'partially_paid']), lte(invoices.dueAt, now));
        case 'outstanding':
          return inArray(invoices.status, ['open', 'partially_paid']);
        case 'draft':
        case 'open':
        case 'partially_paid':
        case 'paid':
        case 'void':
          return eq(invoices.status, q.status);
        default:
          return bad('status', 'status must be draft, open, partially_paid, paid, void, overdue or outstanding');
      }
    })();
    const rows = await this.db
      .select({ inv: invoices, customer: customers })
      .from(invoices)
      .innerJoin(customers, eq(customers.id, invoices.customerId))
      .where(
        where(
          eq(invoices.merchantId, merchantId),
          eq(invoices.mode, mode),
          statusFilter,
          q.customerId && isUuid(q.customerId) ? eq(invoices.customerId, q.customerId) : undefined,
          search
            ? or(
                ilike(invoices.number, `%${escapeLike(search)}%`),
                ilike(customers.name, `%${escapeLike(search)}%`),
                ilike(customers.email, `%${escapeLike(search)}%`),
              )
            : undefined,
          keysetWhere(invoices.createdAt, invoices.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(invoices.createdAt, invoices.id))
      .limit(limit + 1);
    const page = keysetPage(
      rows.map((r) => ({ ...r, id: r.inv.id, createdAt: r.inv.createdAt })),
      limit,
    );
    const items = await this.itemsFor(page.data.map((r) => r.inv.id));
    const scales = await this.scales(page.data.map((r) => r.inv.asset));
    return {
      data: page.data.map((r) => invoiceView(r.inv, items.get(r.inv.id) ?? [], r.customer, scales.get(r.inv.asset)!, this.ctx(now))),
      meta: page.meta,
    };
  }

  /** The numbers at the top of the invoices list, per currency. */
  async summary(merchantId: string, mode: KeyMode) {
    const now = new Date();
    const since = new Date(now.getTime() - 30 * 86_400_000);
    const owedRows = (await this.db.execute(sql`
      SELECT asset,
        count(*) FILTER (WHERE status IN ('open','partially_paid'))::int AS outstanding_count,
        coalesce(sum(greatest(total_minor - amount_paid_minor, 0)) FILTER (WHERE status IN ('open','partially_paid')), 0)::text AS outstanding_minor,
        count(*) FILTER (WHERE status IN ('open','partially_paid') AND due_at < ${now.toISOString()}::timestamptz)::int AS overdue_count,
        coalesce(sum(greatest(total_minor - amount_paid_minor, 0)) FILTER (WHERE status IN ('open','partially_paid') AND due_at < ${now.toISOString()}::timestamptz), 0)::text AS overdue_minor,
        count(*) FILTER (WHERE status = 'draft')::int AS draft_count
      FROM ${invoices}
      WHERE merchant_id = ${merchantId} AND mode = ${mode}
      GROUP BY asset
    `)) as unknown as Array<{ asset: string; outstanding_count: number; outstanding_minor: string; overdue_count: number; overdue_minor: string; draft_count: number }>;
    const paidRows = (await this.db.execute(sql`
      SELECT i.asset, coalesce(sum(p.amount_minor), 0)::text AS paid_minor
      FROM ${invoicePayments} p JOIN ${invoices} i ON i.id = p.invoice_id
      WHERE i.merchant_id = ${merchantId} AND i.mode = ${mode} AND p.paid_at >= ${since.toISOString()}::timestamptz
      GROUP BY i.asset
    `)) as unknown as Array<{ asset: string; paid_minor: string }>;
    const assets = [...new Set([...owedRows.map((r) => r.asset), ...paidRows.map((r) => r.asset)])];
    const scales = await this.scales(assets);
    return {
      data: assets.map((asset) => {
        const o = owedRows.find((r) => r.asset === asset);
        const p = paidRows.find((r) => r.asset === asset);
        const scale = scales.get(asset)!;
        return {
          asset,
          outstanding: { count: o?.outstanding_count ?? 0, amount: major(o?.outstanding_minor ?? '0', scale) },
          overdue: { count: o?.overdue_count ?? 0, amount: major(o?.overdue_minor ?? '0', scale) },
          paidLast30Days: major(p?.paid_minor ?? '0', scale),
          drafts: o?.draft_count ?? 0,
        };
      }),
    };
  }

  /** One invoice with its payments and its timeline. */
  async get(merchantId: string, mode: KeyMode, id: string) {
    const inv = await this.row(merchantId, mode, id);
    return this.detail(inv);
  }

  private async detail(inv: InvoiceRow) {
    const scale = await this.money.assetScale(inv.asset);
    const [items, customer, paid, timeline] = await Promise.all([
      this.db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, inv.id)),
      this.db.select().from(customers).where(eq(customers.id, inv.customerId)),
      this.db
        .select({ p: invoicePayments, refunded: payments.refundedMinor })
        .from(invoicePayments)
        .leftJoin(payments, eq(payments.id, invoicePayments.paymentId))
        .where(eq(invoicePayments.invoiceId, inv.id))
        .orderBy(asc(invoicePayments.paidAt)),
      this.db.select().from(invoiceActivity).where(eq(invoiceActivity.invoiceId, inv.id)).orderBy(asc(invoiceActivity.createdAt)),
    ]);
    return {
      ...invoiceView(inv, items, customer[0] ?? null, scale, this.ctx(new Date())),
      payments: paid.map((r) => invoicePaymentView(r.p, scale, r.refunded && r.refunded !== '0' ? r.refunded : null)),
      timeline: timeline.map(activityView),
    };
  }

  // --- Drafts --------------------------------------------------------------------------

  async create(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, input: InvoiceInput & { send?: unknown }) {
    const template = await this.templateFor(merchant.id, input.templateId);
    const asset = await this.asset(input.asset ?? template?.asset ?? merchant.defaultAsset);
    const scale = await this.money.assetScale(asset);
    const lines = parseLines(input.items ?? template?.items, scale);
    const t = totals(lines);
    this.assertPayableTotal(t.totalMinor, scale, asset);
    const customer = await this.customerFor(merchant.id, mode, input);
    const now = new Date();

    const inv = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(invoices)
        .values({
          merchantId: merchant.id,
          mode,
          customerId: customer.id,
          templateId: template?.id ?? null,
          asset,
          subtotalMinor: t.subtotalMinor.toString(),
          taxMinor: t.taxMinor.toString(),
          totalMinor: t.totalMinor.toString(),
          taxLabel: optionalText(input.taxLabel, 'taxLabel', 30) ?? template?.taxLabel ?? null,
          // The business's own VAT/NTN from its profile, unless this invoice or its template says otherwise.
          merchantTaxId: optionalText(input.merchantTaxId, 'merchantTaxId', 40) ?? template?.merchantTaxId ?? merchant.vatNumber ?? null,
          notes: optionalText(input.notes, 'notes', 2000) ?? template?.notes ?? null,
          footer: optionalText(input.footer, 'footer', 500) ?? template?.footer ?? null,
          allowPartial: optionalBool(input.allowPartial, 'allowPartial') ?? template?.allowPartial ?? false,
          autoReminders: optionalBool(input.autoReminders, 'autoReminders') ?? template?.autoReminders ?? true,
          dueAt: this.dueAt(input, template?.dueInDays ?? null, now),
          createdByKind: actor.kind,
          createdBy: actor.id,
        })
        .returning();
      await this.writeLines(tx, created.id, lines);
      await this.activity(tx, created.id, 'created', actor, { total: major(t.totalMinor, scale), lines: lines.length });
      return created;
    });
    if (input.send === true) return this.send(merchant, mode, actor, inv.id);
    return this.detail(inv);
  }

  /** Changes a draft. Lines, when given, replace the old ones; everything not given is kept. */
  async update(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, id: string, input: InvoiceInput) {
    const inv = await this.row(merchant.id, mode, id);
    if (inv.status !== 'draft') {
      throw new DomainError(ErrorCode.CONFLICT, 'Only a draft can be edited. A sent invoice can be voided and issued again.', [
        { issue: 'not_draft' },
      ]);
    }
    const asset = input.asset !== undefined ? await this.asset(input.asset) : inv.asset;
    const scale = await this.money.assetScale(asset);
    if (asset !== inv.asset && input.items === undefined) {
      bad('items', 'Changing the currency needs the lines again, priced in the new currency', 'items_required');
    }
    const lines = input.items !== undefined ? parseLines(input.items, scale) : null;
    const t = lines ? totals(lines) : null;
    if (t) this.assertPayableTotal(t.totalMinor, scale, asset);
    const customer = input.customerId !== undefined || input.customer !== undefined ? await this.customerFor(merchant.id, mode, input) : null;

    const patch: Partial<typeof invoices.$inferInsert> = { updatedAt: new Date(), asset };
    if (customer) patch.customerId = customer.id;
    if (t) Object.assign(patch, { subtotalMinor: t.subtotalMinor.toString(), taxMinor: t.taxMinor.toString(), totalMinor: t.totalMinor.toString() });
    const text = (k: 'taxLabel' | 'merchantTaxId' | 'notes' | 'footer', max: number) => {
      const v = optionalText(input[k], k, max);
      if (v !== undefined) patch[k] = v;
    };
    text('taxLabel', 30);
    text('merchantTaxId', 40);
    text('notes', 2000);
    text('footer', 500);
    const ap = optionalBool(input.allowPartial, 'allowPartial');
    if (ap !== undefined) patch.allowPartial = ap;
    const ar = optionalBool(input.autoReminders, 'autoReminders');
    if (ar !== undefined) patch.autoReminders = ar;
    if (input.dueDate !== undefined || input.dueInDays !== undefined) patch.dueAt = this.dueAt(input, null, new Date());

    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx.update(invoices).set(patch).where(and(eq(invoices.id, inv.id), eq(invoices.status, 'draft'))).returning();
      if (!row) throw new DomainError(ErrorCode.CONFLICT, 'The invoice was sent while you were editing it.', [{ issue: 'not_draft' }]);
      if (lines) {
        await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, inv.id));
        await this.writeLines(tx, inv.id, lines);
      }
      await this.activity(tx, inv.id, 'edited', actor, {});
      return row;
    });
    return this.detail(updated);
  }

  /** A draft that was never sent can simply go; it never had a number. */
  async remove(merchantId: string, mode: KeyMode, id: string): Promise<void> {
    const inv = await this.row(merchantId, mode, id);
    if (inv.status !== 'draft') {
      throw new DomainError(ErrorCode.CONFLICT, 'Only a draft can be deleted. Void a sent invoice instead.', [{ issue: 'not_draft' }]);
    }
    await this.db.delete(invoices).where(and(eq(invoices.id, inv.id), eq(invoices.status, 'draft')));
  }

  // --- Sending ----------------------------------------------------------------------------

  /**
   * Issues the invoice: its number, the link the customer pays on, and — in live
   * mode — the message that tells them (in-app for a FinFusion customer, email
   * otherwise). In test mode nobody is told anything (ADR-014 §7); the link
   * works, and the business can open it.
   */
  async send(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, id: string) {
    const inv = await this.row(merchant.id, mode, id);
    if (inv.status !== 'draft') {
      throw new DomainError(ErrorCode.CONFLICT, 'This invoice has already been sent. Send a reminder instead.', [{ issue: 'already_sent' }]);
    }
    if (mode === 'live' && !merchant.liveEnabledAt) {
      throw new DomainError(ErrorCode.KYB_REQUIRED, 'Live invoices can be sent once the business is verified.', [{ issue: 'live_not_enabled' }]);
    }
    if (inv.dueAt <= new Date()) {
      bad('dueDate', 'The due date has passed. Set a new one before sending.', 'past_due_date');
    }
    const [customer] = await this.db.select().from(customers).where(eq(customers.id, inv.customerId));
    const scale = await this.money.assetScale(inv.asset);
    const now = new Date();

    const sent = await this.db.transaction(async (tx) => {
      const number = await this.nextNumber(tx, merchant.id, mode);
      const [row] = await tx
        .update(invoices)
        .set({
          status: 'open',
          number,
          publicToken: randomBase62(24),
          sentAt: now,
          billToName: customer?.name ?? null,
          billToEmail: customer?.email ?? null,
          nextReminderAt: nextReminder({ ...inv, status: 'open', sentAt: now }, this.dayMs),
          updatedAt: now,
        })
        .where(and(eq(invoices.id, inv.id), eq(invoices.status, 'draft')))
        .returning();
      if (!row) throw new DomainError(ErrorCode.CONFLICT, 'This invoice has already been sent.', [{ issue: 'already_sent' }]);
      const delivery = mode === 'test' ? 'test_mode' : customer?.userId ? 'finfusion' : customer?.email ? 'email' : 'link';
      await this.activity(tx, row.id, 'sent', actor, { number, delivery });
      await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'invoice.sent', objectId: row.id, data: this.eventData(row, scale) });
      if (mode === 'live') await this.announce(tx, merchant, row, customer ?? null, scale, false);
      return row;
    });
    return this.detail(sent);
  }

  /** A reminder, now. Live only reaches the customer; test mode records that one would have. */
  async remind(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, id: string) {
    const inv = await this.row(merchant.id, mode, id);
    if (inv.status !== 'open' && inv.status !== 'partially_paid') {
      throw new DomainError(ErrorCode.CONFLICT, 'Only an invoice that is still owed can be chased.', [{ issue: 'not_owed' }]);
    }
    const now = new Date();
    if (inv.lastReminderAt && now.getTime() - inv.lastReminderAt.getTime() < REMINDER_COOLDOWN_MS) {
      throw new DomainError(ErrorCode.RATE_LIMITED, 'A reminder went out in the last ten minutes. Give the customer a moment.', [
        { issue: 'reminder_cooldown' },
      ]);
    }
    const [customer] = await this.db.select().from(customers).where(eq(customers.id, inv.customerId));
    const scale = await this.money.assetScale(inv.asset);
    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx.update(invoices).set({ lastReminderAt: now, updatedAt: now }).where(eq(invoices.id, inv.id)).returning();
      await this.activity(tx, inv.id, 'reminder_sent', actor, { automatic: false, delivered: mode === 'live' });
      if (mode === 'live') await this.announce(tx, merchant, row, customer ?? null, scale, true);
      return row;
    });
    return this.detail(updated);
  }

  /**
   * Voids an invoice nobody has paid anything against. Its open checkout
   * sessions are expired with it, so a customer half-way through paying is
   * stopped rather than charged for a bill that no longer exists.
   */
  async void(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, id: string, reason?: unknown) {
    const inv = await this.row(merchant.id, mode, id);
    if (inv.status === 'draft') {
      throw new DomainError(ErrorCode.CONFLICT, 'A draft is deleted, not voided.', [{ issue: 'is_draft' }]);
    }
    if (inv.status === 'void') return this.detail(inv);
    if (BigInt(inv.amountPaidMinor) > 0n) {
      throw new DomainError(
        ErrorCode.CONFLICT,
        'Money has been paid against this invoice. Refund those payments, or record what is left as settled, rather than voiding it.',
        [{ issue: 'has_payments' }],
      );
    }
    const why = optionalText(reason, 'reason', 300) ?? null;
    const scale = await this.money.assetScale(inv.asset);
    const now = new Date();
    const voided = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(invoices)
        .set({ status: 'void', voidedAt: now, voidReason: why, updatedAt: now })
        .where(and(eq(invoices.id, inv.id), inArray(invoices.status, ['open']), eq(invoices.amountPaidMinor, '0')))
        .returning();
      if (!row) throw new DomainError(ErrorCode.CONFLICT, 'A payment arrived while you were voiding this invoice.', [{ issue: 'has_payments' }]);
      await this.activity(tx, inv.id, 'voided', actor, why ? { reason: why } : {});
      await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'invoice.voided', objectId: row.id, data: this.eventData(row, scale) });
      return row;
    });
    const open = await this.db
      .select({ id: checkoutSessions.id })
      .from(checkoutSessions)
      .where(and(eq(checkoutSessions.source, 'invoice'), eq(checkoutSessions.sourceRef, inv.id), eq(checkoutSessions.status, 'open')));
    for (const s of open) await this.sessions.expire(merchant.id, mode, s.id).catch(() => undefined);
    return this.detail(voided);
  }

  // --- Money received another way --------------------------------------------------------

  /** Cash at the counter, a bank transfer: the business's own record. Nothing moves in FinFusion. */
  async recordManualPayment(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, id: string, input: ManualPaymentInput) {
    const inv = await this.row(merchant.id, mode, id);
    if (inv.status !== 'open' && inv.status !== 'partially_paid') {
      throw new DomainError(ErrorCode.CONFLICT, 'Payments can be recorded only against an invoice that is still owed.', [{ issue: 'not_owed' }]);
    }
    const scale = await this.money.assetScale(inv.asset);
    const amount = parseAmount(input.amount, scale);
    const due = owed(BigInt(inv.totalMinor), BigInt(inv.amountPaidMinor)).amountDueMinor;
    if (amount <= 0n) bad('amount', 'amount must be more than zero', 'not_positive');
    if (amount > due) bad('amount', `amount is more than the ${major(due, scale)} ${inv.asset} still owed`, 'more_than_due');
    const method = input.method ?? 'other';
    if (typeof method !== 'string' || !(MANUAL_PAYMENT_METHODS as readonly string[]).includes(method)) {
      bad('method', `method must be one of ${MANUAL_PAYMENT_METHODS.join(', ')}`);
    }
    if (input.paidAt !== undefined && typeof input.paidAt !== 'string') bad('paidAt', 'paidAt must be a date');
    const paidAt = typeof input.paidAt === 'string' ? new Date(input.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt > new Date(Date.now() + 60_000)) bad('paidAt', 'paidAt must be a date that is not in the future');
    const reference = optionalText(input.reference, 'reference', 100) ?? null;
    const note = optionalText(input.note, 'note', 300) ?? null;

    const now = new Date();
    const updated = await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(invoices).where(eq(invoices.id, inv.id)).for('update');
      const paid = BigInt(locked.amountPaidMinor) + amount;
      const total = BigInt(locked.totalMinor);
      if (paid > total) bad('amount', 'amount is more than what is still owed', 'more_than_due');
      const status: InvoiceStatus = paid >= total ? 'paid' : 'partially_paid';
      const [row] = await tx
        .update(invoices)
        .set({ amountPaidMinor: paid.toString(), status, paidAt: status === 'paid' ? now : null, updatedAt: now })
        .where(eq(invoices.id, inv.id))
        .returning();
      const [p] = await tx
        .insert(invoicePayments)
        .values({ invoiceId: inv.id, kind: 'manual', amountMinor: amount.toString(), method, reference, note, paidAt, recordedBy: actor.id })
        .returning();
      await this.activity(tx, inv.id, 'manual_payment', actor, { amount: major(amount, scale), method, invoicePaymentId: p.id });
      const data = { ...this.eventData(row, scale), payment: { id: p.id, amount: major(amount, scale), method } };
      await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'invoice.payment_succeeded', objectId: row.id, data });
      if (status === 'paid') await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'invoice.paid', objectId: row.id, data });
      return row;
    });
    return this.detail(updated);
  }

  /** Takes back a manual record made in error. A FinFusion payment is refunded instead, never deleted. */
  async removeManualPayment(merchant: MerchantRow, mode: KeyMode, actor: InvoiceActor, id: string, invoicePaymentId: string) {
    const inv = await this.row(merchant.id, mode, id);
    if (inv.status === 'void') throw new DomainError(ErrorCode.CONFLICT, 'This invoice is void.', [{ issue: 'void' }]);
    const [p] = isUuid(invoicePaymentId)
      ? await this.db
          .select()
          .from(invoicePayments)
          .where(and(eq(invoicePayments.id, invoicePaymentId), eq(invoicePayments.invoiceId, inv.id)))
      : [];
    if (!p) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found on this invoice');
    if (p.kind !== 'manual') {
      throw new DomainError(ErrorCode.CONFLICT, 'A FinFusion payment cannot be removed. Refund it from the payment instead.', [
        { issue: 'not_manual' },
      ]);
    }
    const scale = await this.money.assetScale(inv.asset);
    const now = new Date();
    const updated = await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(invoices).where(eq(invoices.id, inv.id)).for('update');
      await tx.delete(invoicePayments).where(eq(invoicePayments.id, p.id));
      const paid = BigInt(locked.amountPaidMinor) - BigInt(p.amountMinor);
      const total = BigInt(locked.totalMinor);
      const status: InvoiceStatus = paid <= 0n ? 'open' : paid >= total ? 'paid' : 'partially_paid';
      const [row] = await tx
        .update(invoices)
        .set({ amountPaidMinor: (paid < 0n ? 0n : paid).toString(), status, paidAt: status === 'paid' ? locked.paidAt : null, updatedAt: now })
        .where(eq(invoices.id, inv.id))
        .returning();
      await this.activity(tx, inv.id, 'manual_payment_removed', actor, { amount: major(p.amountMinor, scale), invoicePaymentId: p.id });
      return row;
    });
    return this.detail(updated);
  }

  // --- Templates --------------------------------------------------------------------------

  async listTemplates(merchantId: string) {
    const rows = await this.db.select().from(invoiceTemplates).where(eq(invoiceTemplates.merchantId, merchantId)).orderBy(asc(invoiceTemplates.name));
    return rows.map(templateView);
  }

  async getTemplate(merchantId: string, id: string) {
    return templateView(await this.templateRow(merchantId, id));
  }

  async createTemplate(merchant: MerchantRow, actor: InvoiceActor, input: TemplateInput) {
    const values = await this.templateValues(merchant, input, null);
    try {
      const [row] = await this.db
        .insert(invoiceTemplates)
        .values({ ...values, merchantId: merchant.id, createdBy: actor.id } as typeof invoiceTemplates.$inferInsert)
        .returning();
      return templateView(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, 'A template with this name already exists', [{ field: 'name', issue: 'duplicate' }]);
      throw e;
    }
  }

  async updateTemplate(merchant: MerchantRow, id: string, input: TemplateInput) {
    const old = await this.templateRow(merchant.id, id);
    const values = await this.templateValues(merchant, input, old);
    try {
      const [row] = await this.db
        .update(invoiceTemplates)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(invoiceTemplates.id, old.id))
        .returning();
      return templateView(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, 'A template with this name already exists', [{ field: 'name', issue: 'duplicate' }]);
      throw e;
    }
  }

  async deleteTemplate(merchantId: string, id: string): Promise<void> {
    const old = await this.templateRow(merchantId, id);
    await this.db.delete(invoiceTemplates).where(eq(invoiceTemplates.id, old.id));
  }

  private async templateValues(merchant: MerchantRow, input: TemplateInput, old: typeof invoiceTemplates.$inferSelect | null) {
    const name = input.name === undefined ? old?.name : typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 80) bad('name', 'name must be 1–80 characters');
    const asset = input.asset !== undefined ? await this.asset(input.asset) : (old?.asset ?? merchant.defaultAsset);
    const scale = await this.money.assetScale(asset);
    let items: TemplateItem[] = old?.items ?? [];
    if (input.items !== undefined) {
      if (!Array.isArray(input.items) || input.items.length > 100) bad('items', 'items must be a list of at most 100 lines');
      if (input.items.length > 0) parseLines(input.items, scale); // validated as an invoice would be; stored as given
      // Already validated by parseLines above; kept as the strings they were given.
      items = (input.items as Array<Record<string, unknown>>).map((i) => ({
        description: asText(i.description, '').trim(),
        quantity: asText(i.quantity, '1'),
        unitAmount: asText(i.unitAmount, ''),
        taxRate: asText(i.taxRate, '0'),
      }));
    } else if (input.asset !== undefined && old && asset !== old.asset && items.length) {
      bad('items', 'Changing the currency needs the lines again, priced in the new currency', 'items_required');
    }
    const pick = <T>(v: T | undefined, fallback: T): T => (v === undefined ? fallback : v);
    return {
      name,
      asset,
      items,
      notes: pick(optionalText(input.notes, 'notes', 2000), old?.notes ?? null),
      footer: pick(optionalText(input.footer, 'footer', 500), old?.footer ?? null),
      taxLabel: pick(optionalText(input.taxLabel, 'taxLabel', 30), old?.taxLabel ?? null),
      merchantTaxId: pick(optionalText(input.merchantTaxId, 'merchantTaxId', 40), old?.merchantTaxId ?? null),
      dueInDays: input.dueInDays === null ? null : pick(dueDays(input.dueInDays), old?.dueInDays ?? null),
      allowPartial: pick(optionalBool(input.allowPartial, 'allowPartial'), old?.allowPartial ?? false),
      autoReminders: pick(optionalBool(input.autoReminders, 'autoReminders'), old?.autoReminders ?? true),
    };
  }

  // --- The customer's side -------------------------------------------------------------------

  /**
   * What the person holding the link sees. The first open is recorded — "the
   * customer has seen it" is the question every business asks next.
   */
  async publicView(token: string) {
    const { inv, merchant } = await this.byToken(token);
    if (!inv.viewedAt) {
      const now = new Date();
      const [first] = await this.db
        .update(invoices)
        .set({ viewedAt: now })
        .where(and(eq(invoices.id, inv.id), isNull(invoices.viewedAt)))
        .returning({ id: invoices.id });
      if (first) await this.activity(this.db, inv.id, 'viewed', { kind: 'customer', id: null }, {});
    }
    const scale = await this.money.assetScale(inv.asset);
    const [items, paid, settings] = await Promise.all([
      this.db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, inv.id)),
      this.db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, inv.id)).orderBy(asc(invoicePayments.paidAt)),
      this.settings.get(merchant.id),
    ]);
    const view = invoiceView(inv, items, null, scale, this.ctx(new Date()));
    const due = BigInt(inv.totalMinor) - BigInt(inv.amountPaidMinor);
    const min = minimumCharge(scale);
    return {
      number: view.number,
      mode: view.mode,
      status: view.status,
      overdue: view.overdue,
      merchant: brand(merchant, settings),
      billTo: { name: inv.billToName, email: inv.billToEmail },
      asset: view.asset,
      items: view.items,
      subtotal: view.subtotal,
      tax: view.tax,
      taxLabel: view.taxLabel,
      merchantTaxId: view.merchantTaxId,
      total: view.total,
      amountPaid: view.amountPaid,
      amountDue: view.amountDue,
      notes: view.notes,
      footer: view.footer,
      dueAt: view.dueAt,
      sentAt: view.sentAt,
      paidAt: view.paidAt,
      voidedAt: view.voidedAt,
      payments: paid.map((p) => ({
        amount: major(p.amountMinor, scale),
        method: p.kind === 'finfusion' ? ('finfusion' as const) : ('recorded' as const),
        paidAt: p.paidAt.toISOString(),
      })),
      payable: (inv.status === 'open' || inv.status === 'partially_paid') && due > 0n,
      allowPartial: inv.allowPartial,
      /** The smallest part-payment accepted, or the whole remainder when less than that is owed. */
      minimumPayment: major(due > 0n && due < min ? due : min, scale),
      pdfUrl: `${this.env.WEB_URL}/api/v1/checkout/invoices/${token}/pdf`,
    };
  }

  /**
   * Opens a checkout for the invoice — the whole remainder, or a part of it when
   * the business allows that. The checkout is an ordinary one (wallet or card,
   * 3-D Secure, the same receipt) whose source is `invoice`; when it is paid, the
   * acquiring engine puts the payment against the invoice in the same
   * transaction (`apply-payment.ts`).
   */
  async openPayment(token: string, input: { amount?: unknown }) {
    const { inv, merchant } = await this.byToken(token);
    if (inv.status !== 'open' && inv.status !== 'partially_paid') {
      throw new DomainError(ErrorCode.CONFLICT, inv.status === 'paid' ? 'This invoice is already paid.' : 'This invoice can no longer be paid.', [
        { issue: inv.status === 'paid' ? 'already_paid' : 'not_payable' },
      ]);
    }
    const scale = await this.money.assetScale(inv.asset);
    const due = owed(BigInt(inv.totalMinor), BigInt(inv.amountPaidMinor)).amountDueMinor;
    let amount = due;
    if (input.amount !== undefined && input.amount !== null && input.amount !== '') {
      amount = parseAmount(input.amount, scale);
      if (amount > due) bad('amount', `That is more than the ${major(due, scale)} ${inv.asset} owed`, 'more_than_due');
      if (amount < due) {
        if (!inv.allowPartial) bad('amount', 'This invoice must be paid in full', 'partial_not_allowed');
        if (amount < minimumCharge(scale)) bad('amount', `The smallest payment is ${major(minimumCharge(scale), scale)} ${inv.asset}`, 'below_minimum');
      }
    }
    const back = `${this.env.WEB_URL}/invoice/${token}`;
    const session = await this.sessions.create(
      merchant,
      inv.mode,
      {
        amount: major(amount, scale),
        asset: inv.asset,
        description: amount < due ? `Part payment of invoice ${inv.number}` : `Invoice ${inv.number}`,
        orderReference: inv.number,
        successUrl: back,
        cancelUrl: back,
      },
      { source: 'invoice', sourceRef: inv.id, createdBy: { kind: 'public', id: null }, defaultTtlMinutes: 60, ownReturn: true },
    );
    return { id: session.id, url: session.url, amount: major(amount, scale), asset: inv.asset };
  }

  async publicPdf(token: string) {
    const { inv, merchant } = await this.byToken(token);
    return this.pdfFor(inv, merchant);
  }

  async pdf(merchant: MerchantRow, mode: KeyMode, id: string) {
    return this.pdfFor(await this.row(merchant.id, mode, id), merchant);
  }

  private async pdfFor(inv: InvoiceRow, merchant: MerchantRow) {
    const scale = await this.money.assetScale(inv.asset);
    const [items, [customer], paid] = await Promise.all([
      this.db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, inv.id)),
      this.db.select().from(customers).where(eq(customers.id, inv.customerId)),
      this.db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, inv.id)).orderBy(asc(invoicePayments.paidAt)),
    ]);
    const view = invoiceView(inv, items, customer ?? null, scale, this.ctx(new Date()));
    const body = renderInvoicePdf({
      merchant: { name: merchant.displayName, legalName: merchant.legalName, email: merchant.supportEmail, website: merchant.website, country: merchant.country },
      invoice: view,
      payments: paid.map((p) => ({ amount: major(p.amountMinor, scale), paidAt: p.paidAt, method: p.kind === 'finfusion' ? 'FinFusion' : (p.method ?? 'other') })),
    });
    const name = `${inv.number ?? 'draft-invoice'}.pdf`;
    return { body, filename: name, etag: `"${inv.id}-${inv.updatedAt.getTime()}"` };
  }

  // --- The clock: overdue and reminders ----------------------------------------------------

  /**
   * One pass of the schedule. An invoice past its due date is marked overdue
   * once (`invoice.overdue`). A reminder goes out when one of the offsets in
   * `REMINDER_OFFSETS_DAYS` has come round since the invoice was sent — only
   * the latest, if the job was down and several came due together, so a
   * customer is never sent three reminders in one minute.
   */
  async runSchedule(now = new Date()): Promise<{ overdue: number; reminders: number }> {
    let overdue = 0;
    let reminders = 0;
    // Only invoices with something to do: a reminder that has come round, or a
    // due date that has passed without being marked. Oldest first, so a backlog
    // drains in order.
    const due = await this.db
      .select({ inv: invoices, merchant: merchants })
      .from(invoices)
      .innerJoin(merchants, eq(merchants.id, invoices.merchantId))
      .where(
        and(
          inArray(invoices.status, ['open', 'partially_paid']),
          or(
            and(eq(invoices.autoReminders, true), lte(invoices.nextReminderAt, now)),
            and(isNull(invoices.overdueAt), lte(invoices.dueAt, now)),
          ),
        ),
      )
      .orderBy(asc(invoices.dueAt))
      .limit(500);

    for (const { inv, merchant } of due) {
      if (isOverdue(inv, now) && !inv.overdueAt) {
        const scale = await this.money.assetScale(inv.asset);
        const marked = await this.db.transaction(async (tx) => {
          const [row] = await tx.update(invoices).set({ overdueAt: now }).where(and(eq(invoices.id, inv.id), isNull(invoices.overdueAt))).returning();
          if (!row) return false;
          await this.activity(tx, inv.id, 'overdue', { kind: 'system', id: null }, {});
          await recordMerchantEvent(tx, { merchantId: inv.merchantId, mode: inv.mode, type: 'invoice.overdue', objectId: inv.id, data: this.eventData(row, scale) });
          return true;
        });
        if (marked) overdue++;
      }
      if (!inv.autoReminders || !inv.sentAt) continue;
      const ripe = REMINDER_OFFSETS_DAYS.filter((offset) => {
        if (inv.remindersSent.includes(offset)) return false;
        const at = inv.dueAt.getTime() + offset * this.dayMs;
        return at <= now.getTime() && at > inv.sentAt!.getTime();
      });
      if (ripe.length === 0) {
        // Woken by a stored time that no longer applies — recompute it, so the
        // row does not match again on every tick.
        const next = nextReminder(inv, this.dayMs);
        if (inv.nextReminderAt && (!next || next.getTime() !== inv.nextReminderAt.getTime())) {
          await this.db.update(invoices).set({ nextReminderAt: next }).where(eq(invoices.id, inv.id));
        }
        continue;
      }
      const latest = Math.max(...ripe);
      const scale = await this.money.assetScale(inv.asset);
      const [customer] = await this.db.select().from(customers).where(eq(customers.id, inv.customerId));
      const sentOne = await this.db.transaction(async (tx) => {
        const remindersSent = [...inv.remindersSent, ...ripe];
        const [row] = await tx
          .update(invoices)
          .set({ remindersSent, lastReminderAt: now, nextReminderAt: nextReminder({ ...inv, remindersSent }, this.dayMs) })
          .where(and(eq(invoices.id, inv.id), sql`NOT (${invoices.remindersSent} && ${sql.raw(`ARRAY[${ripe.join(',')}]::integer[]`)})`))
          .returning();
        if (!row) return false;
        await this.activity(tx, inv.id, 'reminder_sent', { kind: 'system', id: null }, { automatic: true, offsetDays: latest, delivered: inv.mode === 'live' });
        if (inv.mode === 'live') await this.announce(tx, merchant, row, customer ?? null, scale, true);
        return true;
      });
      if (sentOne) reminders++;
    }
    return { overdue, reminders };
  }

  // --- Helpers -------------------------------------------------------------------------------

  private ctx(now: Date) {
    return { webUrl: this.env.WEB_URL, now, dayMs: this.dayMs };
  }

  async row(merchantId: string, mode: KeyMode, id: string): Promise<InvoiceRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Invoice not found');
    const [row] = await this.db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, id), eq(invoices.merchantId, merchantId), eq(invoices.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Invoice not found');
    return row;
  }

  private async byToken(token: string) {
    if (!/^[A-Za-z0-9]{24}$/.test(token)) throw new DomainError(ErrorCode.NOT_FOUND, 'Invoice not found');
    const [row] = await this.db
      .select({ inv: invoices, merchant: merchants })
      .from(invoices)
      .innerJoin(merchants, eq(merchants.id, invoices.merchantId))
      .where(eq(invoices.publicToken, token))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Invoice not found');
    return row;
  }

  private async itemsFor(ids: string[]): Promise<Map<string, ItemRow[]>> {
    const out = new Map<string, ItemRow[]>();
    if (ids.length === 0) return out;
    const rows = await this.db.select().from(invoiceItems).where(inArray(invoiceItems.invoiceId, ids));
    for (const r of rows) out.set(r.invoiceId, [...(out.get(r.invoiceId) ?? []), r]);
    return out;
  }

  private async scales(assets: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const a of new Set(assets)) out.set(a, await this.money.assetScale(a));
    return out;
  }

  private async asset(raw: unknown): Promise<string> {
    const asset = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if (!(await this.money.fiatAssets()).includes(asset)) bad('asset', 'asset must be a currency this business can take', 'unsupported');
    return asset;
  }

  private assertPayableTotal(totalMinor: bigint, scale: number, asset: string) {
    if (totalMinor < minimumCharge(scale)) {
      bad('items', `An invoice must come to at least ${major(minimumCharge(scale), scale)} ${asset}`, 'below_minimum');
    }
  }

  /** `dueDate` is a calendar date (end of that day, UTC); `dueInDays` counts days on the sandbox clock. */
  private dueAt(input: InvoiceInput, templateDays: number | null, now: Date): Date {
    if (input.dueDate !== undefined && input.dueDate !== null && input.dueDate !== '') {
      if (typeof input.dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) {
        return bad('dueDate', 'dueDate must be a date such as 2026-11-30');
      }
      const at = new Date(`${input.dueDate}T23:59:59.999Z`);
      if (Number.isNaN(at.getTime())) return bad('dueDate', 'dueDate is not a real date');
      if (at <= now) return bad('dueDate', 'dueDate must be in the future', 'past_due_date');
      return at;
    }
    const days = dueDays(input.dueInDays) ?? templateDays ?? DEFAULT_DUE_DAYS;
    return this.clock.addDays(now, days);
  }

  /** The customer by id, by email (found or created), or by FinFusion @tag. */
  private async customerFor(merchantId: string, mode: KeyMode, input: InvoiceInput) {
    return this.customersSvc.resolve(merchantId, mode, input, 'invoice');
  }

  private async templateFor(merchantId: string, raw: unknown) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') return bad('templateId', 'templateId must be a template id');
    return this.templateRow(merchantId, raw);
  }

  private async templateRow(merchantId: string, id: string) {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Template not found');
    const [row] = await this.db
      .select()
      .from(invoiceTemplates)
      .where(and(eq(invoiceTemplates.id, id), eq(invoiceTemplates.merchantId, merchantId)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Template not found');
    return row;
  }

  private async writeLines(tx: Executor, invoiceId: string, lines: Line[]) {
    await tx.insert(invoiceItems).values(
      lines.map((l) => ({
        invoiceId,
        position: l.position,
        description: l.description,
        quantityMilli: l.quantityMilli.toString(),
        unitAmountMinor: l.unitAmountMinor.toString(),
        taxRateBps: l.taxRateBps,
        subtotalMinor: l.subtotalMinor.toString(),
        taxMinor: l.taxMinor.toString(),
      })),
    );
  }

  private async nextNumber(tx: Executor, merchantId: string, mode: KeyMode): Promise<string> {
    const [row] = (await tx.execute(sql`
      INSERT INTO ${invoiceSequences} (merchant_id, mode, last_number) VALUES (${merchantId}, ${mode}, 1)
      ON CONFLICT (merchant_id, mode) DO UPDATE SET last_number = ${invoiceSequences}.last_number + 1
      RETURNING last_number
    `)) as unknown as Array<{ last_number: number }>;
    return `INV-${String(row.last_number).padStart(4, '0')}`;
  }

  private async activity(tx: Executor, invoiceId: string, type: string, actor: { kind: string; id: string | null }, detail: Record<string, unknown>) {
    await tx.insert(invoiceActivity).values({ invoiceId, type, detail, actorKind: actor.kind, actorId: actor.id });
  }

  private eventData(inv: InvoiceRow, scale: number) {
    const { amountDueMinor } = owed(BigInt(inv.totalMinor), BigInt(inv.amountPaidMinor));
    return {
      id: inv.id,
      number: inv.number,
      status: inv.status,
      customerId: inv.customerId,
      asset: inv.asset,
      total: major(inv.totalMinor, scale),
      amountPaid: major(inv.amountPaidMinor, scale),
      amountDue: major(amountDueMinor, scale),
      dueAt: inv.dueAt.toISOString(),
      url: inv.publicToken ? `${this.env.WEB_URL}/invoice/${inv.publicToken}` : null,
    };
  }

  /** `invoice.sent` on the bus: the relay tells a FinFusion customer in-app and anyone else by email. */
  private async announce(tx: Executor, merchant: MerchantRow, inv: InvoiceRow, customer: typeof customers.$inferSelect | null, scale: number, reminder: boolean) {
    const { amountDueMinor } = owed(BigInt(inv.totalMinor), BigInt(inv.amountPaidMinor));
    await enqueueEvent(tx, Topics.invoice.sent, inv.id, {
      invoiceId: inv.id,
      merchantId: merchant.id,
      merchantName: merchant.displayName,
      number: inv.number!,
      customerId: inv.customerId,
      customerUserId: customer?.userId ?? null,
      customerEmail: customer?.email ?? null,
      asset: inv.asset,
      total: major(inv.totalMinor, scale),
      amountDue: major(amountDueMinor, scale),
      dueDate: inv.dueAt.toISOString(),
      dueOn: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(inv.dueAt),
      invoiceUrl: `${this.env.WEB_URL}/invoice/${inv.publicToken}`,
      reminder,
    });
  }
}

/** A string or a number as the string a person typed; anything else is the fallback. */
function asText(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : fallback;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

