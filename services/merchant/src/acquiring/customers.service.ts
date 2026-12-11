import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit, type Page } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import type { Executor } from '../db/executor.js';
import { customers, merchants, paymentMandates, type KeyMode } from '../db/schema.js';
import { ProfileClient } from '../clients/profile.client.js';
import { checkMetadata, isUniqueViolation, isUuid, keysetOrder, keysetPage, keysetWhere, recordMerchantEvent, where } from './common.js';

type CustomerRow = typeof customers.$inferSelect;

/** How many saved methods the customer's page lists; one more is fetched to say honestly whether there are more. */
export const MINE_LIMIT = 200;
type MandateRow = typeof paymentMandates.$inferSelect;

export interface CustomerInput {
  email?: unknown;
  name?: unknown;
  phone?: unknown;
  externalRef?: unknown;
  metadata?: unknown;
}

function text(raw: unknown, field: string, max: number, pattern?: RegExp): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.trim().length > max || (pattern && !pattern.test(raw.trim()))) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} is not valid`, [{ field, issue: 'malformed' }]);
  }
  return raw.trim();
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PHONE = /^\+?[0-9 ()-]{6,20}$/;

export function customerView(c: CustomerRow) {
  return {
    id: c.id,
    object: 'customer' as const,
    mode: c.mode,
    email: c.email,
    name: c.name,
    phone: c.phone,
    externalRef: c.externalRef,
    /** True when this customer is a FinFusion account holder. The account itself is never exposed. */
    finfusionAccount: c.userId !== null,
    metadata: c.metadata,
    createdAt: c.createdAt.toISOString(),
  };
}

export function mandateView(m: MandateRow) {
  return {
    id: m.id,
    object: 'mandate' as const,
    mode: m.mode,
    customerId: m.customerId,
    method: m.method,
    card: m.method === 'card' ? { last4: m.cardLast4, scheme: m.cardScheme, expMonth: m.cardExpMonth, expYear: m.cardExpYear } : null,
    status: m.status,
    /** `payment` — saved at a checkout; `setup` — granted without one, for a free trial. */
    createdVia: m.createdVia,
    createdAt: m.createdAt.toISOString(),
    revokedAt: m.revokedAt?.toISOString() ?? null,
    revokedBy: m.revokedBy,
  };
}

/**
 * A merchant's customers and the payment methods they saved (M06 "customer
 * management").
 *
 * Every read and write is scoped by merchant **and mode**: a test key cannot
 * see a live customer, and an id from another merchant reads as not found —
 * never as forbidden, which would confirm it exists.
 */
@Injectable()
export class CustomersService {
  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly profiles: ProfileClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * The customer record for a FinFusion payer, made on their first payment.
   * Idempotent under a race: two first payments at once find one row.
   *
   * Runs in its own transaction, before the payment's: the name lookup is an
   * HTTP call, and a transaction held open across one is a lock held for as
   * long as the profile service takes to answer.
   */
  async ensureForUser(merchantId: string, mode: KeyMode, userId: string): Promise<string> {
    const existing = await this.findForUser(this.db, merchantId, mode, userId);
    if (existing) return existing;

    const names = await this.profiles.displayNames([userId]);
    return this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(customers)
        .values({ merchantId, mode, userId, name: names[userId]?.slice(0, 120) ?? null })
        .onConflictDoNothing()
        .returning();
      if (!created) return (await this.findForUser(tx, merchantId, mode, userId))!;
      await recordMerchantEvent(tx, {
        merchantId,
        mode,
        type: 'customer.created',
        objectId: created.id,
        data: customerView(created),
      });
      return created.id;
    });
  }

  private async findForUser(ex: Executor, merchantId: string, mode: KeyMode, userId: string): Promise<string | undefined> {
    const [row] = await ex
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.merchantId, merchantId), eq(customers.mode, mode), eq(customers.userId, userId)))
      .limit(1);
    return row?.id;
  }

  async create(merchantId: string, mode: KeyMode, input: CustomerInput) {
    const values = {
      email: text(input.email, 'email', 254, EMAIL) ?? null,
      name: text(input.name, 'name', 120) ?? null,
      phone: text(input.phone, 'phone', 20, PHONE) ?? null,
      externalRef: text(input.externalRef, 'externalRef', 100) ?? null,
      metadata: checkMetadata(input.metadata),
    };
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx.insert(customers).values({ merchantId, mode, ...values }).returning();
        await recordMerchantEvent(tx, { merchantId, mode, type: 'customer.created', objectId: row.id, data: customerView(row) });
        return customerView(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new DomainError(ErrorCode.CONFLICT, 'A customer with this externalRef already exists', [
          { field: 'externalRef', issue: 'duplicate' },
        ]);
      }
      throw e;
    }
  }

  async update(merchantId: string, mode: KeyMode, id: string, input: CustomerInput) {
    const row = await this.row(merchantId, mode, id);
    const patch: Partial<typeof customers.$inferInsert> = { updatedAt: new Date() };
    const email = text(input.email, 'email', 254, EMAIL);
    const name = text(input.name, 'name', 120);
    const phone = text(input.phone, 'phone', 20, PHONE);
    const externalRef = text(input.externalRef, 'externalRef', 100);
    if (email !== undefined) patch.email = email;
    if (name !== undefined) patch.name = name;
    if (phone !== undefined) patch.phone = phone;
    if (externalRef !== undefined) patch.externalRef = externalRef;
    if (input.metadata !== undefined) patch.metadata = checkMetadata(input.metadata);
    try {
      const [updated] = await this.db.update(customers).set(patch).where(eq(customers.id, row.id)).returning();
      return customerView(updated);
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new DomainError(ErrorCode.CONFLICT, 'A customer with this externalRef already exists', [
          { field: 'externalRef', issue: 'duplicate' },
        ]);
      }
      throw e;
    }
  }

  async get(merchantId: string, mode: KeyMode, id: string) {
    return customerView(await this.row(merchantId, mode, id));
  }

  /**
   * "Who is this for?", the way invoices and subscriptions ask it: a customer
   * by id; a FinFusion user by @tag (their record found or made, linked to the
   * account); or an email address, found case-insensitively or created.
   */
  async resolve(
    merchantId: string,
    mode: KeyMode,
    input: { customerId?: unknown; customer?: { email?: unknown; name?: unknown; tag?: unknown } | null },
    what = 'invoice',
  ): Promise<CustomerRow> {
    if (typeof input.customerId === 'string' && input.customerId) {
      if (!isUuid(input.customerId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Customer not found');
      return this.row(merchantId, mode, input.customerId);
    }
    const c = input.customer;
    if (!c || typeof c !== 'object') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Say who the ${what} is for: customerId, or customer.email, or customer.tag`, [
        { field: 'customer', issue: 'required' },
      ]);
    }
    if (typeof c.tag === 'string' && c.tag.trim()) {
      const user = await this.profiles.resolve(c.tag.trim());
      const id = await this.ensureForUser(merchantId, mode, user.userId);
      return this.row(merchantId, mode, id);
    }
    if (typeof c.email === 'string' && c.email.trim()) {
      const email = c.email.trim();
      const [existing] = await this.db
        .select()
        .from(customers)
        .where(and(eq(customers.merchantId, merchantId), eq(customers.mode, mode), sql`lower(${customers.email}) = lower(${email})`))
        .limit(1);
      if (existing) return existing;
      const created = await this.create(merchantId, mode, { email, name: c.name });
      return this.row(merchantId, mode, created.id);
    }
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'customer needs an email or a FinFusion @tag', [{ field: 'customer', issue: 'required' }]);
  }

  async row(merchantId: string, mode: KeyMode, id: string): Promise<CustomerRow> {
    const [row] = await this.db
      .select()
      .from(customers)
      .where(and(eq(customers.id, id), eq(customers.merchantId, merchantId), eq(customers.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Customer not found');
    return row;
  }

  async list(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string; email?: string; search?: string }): Promise<Page<ReturnType<typeof customerView>>> {
    const limit = parseLimit(q.limit);
    const search = q.search?.trim().slice(0, 100);
    const rows = await this.db
      .select()
      .from(customers)
      .where(
        where(
          eq(customers.merchantId, merchantId),
          eq(customers.mode, mode),
          q.email ? sql`lower(${customers.email}) = lower(${q.email})` : undefined,
          search
            ? sql`(${customers.name} ILIKE ${'%' + search + '%'} OR ${customers.email} ILIKE ${'%' + search + '%'} OR ${customers.externalRef} = ${search})`
            : undefined,
          keysetWhere(customers.createdAt, customers.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(customers.createdAt, customers.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    return { data: page.data.map(customerView), meta: page.meta };
  }

  // --- Mandates -------------------------------------------------------------------------

  async mandatesFor(merchantId: string, mode: KeyMode, customerId: string) {
    await this.row(merchantId, mode, customerId);
    const rows = await this.db
      .select()
      .from(paymentMandates)
      .where(and(eq(paymentMandates.customerId, customerId), eq(paymentMandates.merchantId, merchantId)))
      .orderBy(desc(paymentMandates.createdAt));
    return rows.map(mandateView);
  }

  async mandate(merchantId: string, mode: KeyMode, id: string): Promise<MandateRow> {
    const [row] = await this.db
      .select()
      .from(paymentMandates)
      .where(and(eq(paymentMandates.id, id), eq(paymentMandates.merchantId, merchantId), eq(paymentMandates.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Saved payment method not found');
    return row;
  }

  /** The merchant stops charging a saved method. Idempotent. */
  async revokeByMerchant(merchantId: string, mode: KeyMode, id: string) {
    const row = await this.mandate(merchantId, mode, id);
    return mandateView(await this.revoke(row, 'merchant'));
  }

  /**
   * The customer's own view: every merchant allowed to charge them without them
   * present. Live only — test mandates belong to a merchant's sandbox, not to a
   * person's account.
   */
  async mine(userId: string) {
    const rows = await this.db
      .select({ mandate: paymentMandates, merchantName: merchants.displayName })
      .from(paymentMandates)
      .innerJoin(merchants, eq(merchants.id, paymentMandates.merchantId))
      .where(and(eq(paymentMandates.userId, userId), eq(paymentMandates.mode, 'live')))
      .orderBy(desc(paymentMandates.createdAt))
      .limit(MINE_LIMIT + 1);
    return rows.map((r) => ({ ...mandateView(r.mandate), merchant: { id: r.mandate.merchantId, name: r.merchantName } }));
  }

  /** The customer withdraws a merchant's permission. Someone else's mandate reads as not found. */
  async revokeMine(userId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(paymentMandates)
      .where(and(eq(paymentMandates.id, id), eq(paymentMandates.userId, userId), eq(paymentMandates.mode, 'live')))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Saved payment method not found');
    return mandateView(await this.revoke(row, 'customer'));
  }

  private async revoke(row: MandateRow, by: 'customer' | 'merchant'): Promise<MandateRow> {
    if (row.status === 'revoked') return row;
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(paymentMandates)
        .set({ status: 'revoked', revokedAt: new Date(), revokedBy: by })
        .where(and(eq(paymentMandates.id, row.id), eq(paymentMandates.status, 'active')))
        .returning();
      if (!updated) {
        const [now] = await tx.select().from(paymentMandates).where(eq(paymentMandates.id, row.id));
        return now;
      }
      await recordMerchantEvent(tx, {
        merchantId: row.merchantId,
        mode: row.mode,
        type: 'mandate.revoked',
        objectId: row.id,
        data: mandateView(updated),
      });
      return updated;
    });
  }
}
