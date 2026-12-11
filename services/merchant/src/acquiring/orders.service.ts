import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { customers, FULFILLMENT_STATUSES, orders, payments, type KeyMode } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { audit } from '../audit/audit.js';
import { customerView } from './customers.service.js';
import { RefundsService } from './refunds.service.js';
import { isUuid, keysetOrder, keysetPage, keysetWhere, recordMerchantEvent, where, type AcquiringActor } from './common.js';
import { orderView, paymentView, type OrderRow } from './views.js';

/**
 * Orders (P06 `GET /orders/:id`; M06 "order lookup"): the merchant's view of a
 * sale — what was bought, what was paid and refunded, whether it has gone out,
 * and what the team noted about it. One per successful payment, opened by the
 * acquiring engine in the same transaction that marked the payment paid.
 */
@Injectable()
export class OrdersService {
  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly refunds: RefundsService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async row(merchantId: string, mode: KeyMode, id: string): Promise<OrderRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Order not found');
    const [o] = await this.db
      .select()
      .from(orders)
      .where(and(eq(orders.id, id), eq(orders.merchantId, merchantId), eq(orders.mode, mode)))
      .limit(1);
    if (!o) throw new DomainError(ErrorCode.NOT_FOUND, 'Order not found');
    return o;
  }

  /** The whole story of one sale. */
  async get(merchantId: string, mode: KeyMode, id: string) {
    const o = await this.row(merchantId, mode, id);
    const scale = await this.money.assetScale(o.asset);
    const [[p], [c], refunds] = await Promise.all([
      this.db.select().from(payments).where(eq(payments.id, o.paymentId)),
      o.customerId ? this.db.select().from(customers).where(eq(customers.id, o.customerId)) : Promise.resolve([]),
      this.refunds.forPayment(o.paymentId, o.asset),
    ]);
    return {
      ...orderView(o, scale),
      payment: paymentView(p, scale),
      customer: c ? customerView(c) : null,
      refunds,
    };
  }

  /** An order by the merchant's own reference — how a support desk finds one. */
  async byReference(merchantId: string, mode: KeyMode, reference: string) {
    const [o] = await this.db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.merchantId, merchantId), eq(orders.mode, mode), eq(orders.reference, reference)))
      .limit(1);
    if (!o) throw new DomainError(ErrorCode.NOT_FOUND, 'Order not found');
    return this.get(merchantId, mode, o.id);
  }

  async list(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string; fulfillment?: string; search?: string }) {
    const limit = parseLimit(q.limit);
    const status =
      q.fulfillment && (FULFILLMENT_STATUSES as readonly string[]).includes(q.fulfillment)
        ? (q.fulfillment as OrderRow['fulfillmentStatus'])
        : undefined;
    const search = q.search?.trim().slice(0, 100);
    const rows = await this.db
      .select()
      .from(orders)
      .where(
        where(
          eq(orders.merchantId, merchantId),
          eq(orders.mode, mode),
          status ? eq(orders.fulfillmentStatus, status) : undefined,
          search ? sql`(${orders.reference} ILIKE ${'%' + search + '%'} OR ${orders.id}::text = ${search})` : undefined,
          keysetWhere(orders.createdAt, orders.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(orders.createdAt, orders.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const scales = new Map<string, number>();
    for (const a of new Set(page.data.map((r) => r.asset))) scales.set(a, await this.money.assetScale(a));
    return { data: page.data.map((o) => orderView(o, scales.get(o.asset)!)), meta: page.meta };
  }

  /** Marks the order sent — or undoes that, or cancels it — with a note of who did it. */
  async setFulfillment(merchantId: string, mode: KeyMode, id: string, status: unknown, actor: AcquiringActor) {
    if (typeof status !== 'string' || !(FULFILLMENT_STATUSES as readonly string[]).includes(status)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `status must be one of: ${FULFILLMENT_STATUSES.join(', ')}`, [
        { field: 'status', issue: 'malformed' },
      ]);
    }
    const o = await this.row(merchantId, mode, id);
    const next = status as OrderRow['fulfillmentStatus'];
    if (o.fulfillmentStatus === next) return this.get(merchantId, mode, id);
    await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(orders)
        .set({ fulfillmentStatus: next, fulfilledAt: next === 'fulfilled' ? new Date() : null, updatedAt: new Date() })
        .where(eq(orders.id, o.id))
        .returning();
      await audit(tx, merchantId, actor, 'order.fulfillment_changed', o.id, { from: o.fulfillmentStatus, to: next });
      if (next === 'fulfilled') {
        await recordMerchantEvent(tx, {
          merchantId,
          mode,
          type: 'order.fulfilled',
          objectId: o.id,
          data: { id: updated.id, reference: updated.reference, paymentId: updated.paymentId, fulfilledAt: updated.fulfilledAt?.toISOString() },
        });
      }
    });
    return this.get(merchantId, mode, id);
  }

  async addNote(merchantId: string, mode: KeyMode, id: string, text: unknown, actor: AcquiringActor) {
    if (typeof text !== 'string' || text.trim().length < 1 || text.trim().length > 1_000) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A note is 1–1000 characters', [{ field: 'text', issue: 'malformed' }]);
    }
    const o = await this.row(merchantId, mode, id);
    if (o.notes.length >= 200) {
      throw new DomainError(ErrorCode.CONFLICT, 'This order has reached its 200-note limit', [{ issue: 'too_many_notes' }]);
    }
    const note = { at: new Date().toISOString(), byUserId: actor.kind === 'user' ? actor.id : null, text: text.trim() };
    await this.db
      .update(orders)
      .set({ notes: sql`${orders.notes} || ${JSON.stringify([note])}::jsonb`, updatedAt: new Date() })
      .where(eq(orders.id, o.id));
    return this.get(merchantId, mode, id);
  }
}
