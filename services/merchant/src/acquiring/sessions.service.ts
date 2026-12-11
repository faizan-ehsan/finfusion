import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { checkoutSessions, customers, payments, type KeyMode, type PaymentSource, SESSION_STATUSES, type SessionStatus } from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { loadMerchantEnv } from '../config/env.js';
import { minimumCharge } from './pricing.js';
import { CheckoutSettingsService, parseMethods } from './settings.service.js';
import {
  MAX_AMOUNT_MAJOR,
  checkMetadata,
  checkUrl,
  isUuid,
  keysetOrder,
  keysetPage,
  keysetWhere,
  lineItemsTotal,
  lineItemsView,
  major,
  parseAmount,
  parseLineItems,
  recordMerchantEvent,
  where,
} from './common.js';
import { toMinor } from '@finfusion/ledger-kit';

export type SessionRow = typeof checkoutSessions.$inferSelect;

export interface SessionInput {
  amount?: unknown;
  asset?: unknown;
  description?: unknown;
  lineItems?: unknown;
  orderReference?: unknown;
  customerId?: unknown;
  customerEmail?: unknown;
  allowedMethods?: unknown;
  savePaymentMethod?: unknown;
  successUrl?: unknown;
  cancelUrl?: unknown;
  metadata?: unknown;
  expiresInMinutes?: unknown;
}

export interface SessionOrigin {
  source: PaymentSource;
  sourceRef?: string | null;
  createdBy: { kind: 'user' | 'api_key' | 'public' | 'system'; id: string | null };
  /** Overrides the merchant's default lifetime — a point-of-sale code should not stay payable for an hour. */
  defaultTtlMinutes?: number;
  /**
   * The return URLs are FinFusion's own pages (a hosted invoice), built by this
   * service from `WEB_URL` rather than typed by a merchant. They are checked to
   * be on that origin instead of against the merchant rule — which asks live
   * URLs to be https, and would refuse the sandbox's `http://localhost` web app.
   */
  ownReturn?: boolean;
}

/** A return URL this service built: it must be on the web app's own origin. */
function ownUrl(raw: unknown, webUrl: string): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('own return URL must be a string');
  const url = new URL(raw);
  if (url.origin !== new URL(webUrl).origin) throw new Error(`own return URL ${url.origin} is not on ${webUrl}`);
  return url.toString();
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Checkout sessions (P06 `POST /checkout/sessions`): one attempt to collect one
 * amount on the hosted page, whatever surface started it.
 *
 * The session is priced here, once, by the merchant — never by the page that
 * displays it. A button on a merchant's site or a link in a message can only
 * *open* a session; the amount comes from this service's row, so editing the
 * page's HTML changes nothing about what is charged.
 */
@Injectable()
export class CheckoutSessionsService {
  private readonly env = loadMerchantEnv();

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly settings: CheckoutSettingsService,
    private readonly metrics: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Where the customer pays: the hosted checkout in the web app (ADR-016). */
  url(sessionId: string): string {
    return `${this.env.WEB_URL.replace(/\/$/, '')}/checkout/${sessionId}`;
  }

  async create(merchant: MerchantRow, mode: KeyMode, input: SessionInput, origin: SessionOrigin) {
    const stop = this.metrics.checkoutCreateLatency.startTimer();
    try {
      assertCanTakePayments(merchant, mode);

      const asset = typeof input.asset === 'string' && input.asset ? input.asset.toUpperCase() : merchant.defaultAsset;
      if (!(await this.money.fiatAssets()).includes(asset)) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, `${asset} is not a currency this checkout can take`, [
          { field: 'asset', issue: 'unsupported' },
        ]);
      }
      const scale = await this.money.assetScale(asset);
      const lineItems = parseLineItems(input.lineItems, scale);
      const itemsTotal = lineItemsTotal(lineItems);
      let amountMinor: bigint;
      if (input.amount !== undefined && input.amount !== null) {
        amountMinor = parseAmount(input.amount, scale);
        if (lineItems.length && itemsTotal !== amountMinor) {
          throw new DomainError(ErrorCode.VALIDATION_ERROR, `amount must equal the line items' total (${major(itemsTotal, scale)})`, [
            { field: 'amount', issue: 'mismatch' },
          ]);
        }
      } else if (lineItems.length) {
        amountMinor = itemsTotal;
      } else {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Give an amount, or line items to total', [
          { field: 'amount', issue: 'required' },
        ]);
      }
      assertChargeable(amountMinor, scale, asset);

      const settings = await this.settings.get(merchant.id);
      const allowedMethods = input.allowedMethods === undefined ? settings.defaultMethods : parseMethods(input.allowedMethods);

      const description = optionalText(input.description, 'description', 200);
      const orderReference = optionalText(input.orderReference, 'orderReference', 100);
      let customerId: string | null = null;
      if (input.customerId !== undefined && input.customerId !== null) {
        if (!isUuid(input.customerId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Customer not found');
        const [c] = await this.db
          .select({ id: customers.id })
          .from(customers)
          .where(and(eq(customers.id, input.customerId), eq(customers.merchantId, merchant.id), eq(customers.mode, mode)))
          .limit(1);
        if (!c) throw new DomainError(ErrorCode.NOT_FOUND, 'Customer not found');
        customerId = c.id;
      }
      const customerEmail = optionalText(input.customerEmail, 'customerEmail', 254);
      if (customerEmail && !EMAIL.test(customerEmail)) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'customerEmail is not an email address', [
          { field: 'customerEmail', issue: 'malformed' },
        ]);
      }

      let ttl = origin.defaultTtlMinutes ?? settings.sessionTtlMinutes;
      if (input.expiresInMinutes !== undefined) {
        const n = input.expiresInMinutes;
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 5 || n > 1440) {
          throw new DomainError(ErrorCode.VALIDATION_ERROR, 'expiresInMinutes must be from 5 to 1440', [
            { field: 'expiresInMinutes', issue: 'out_of_range' },
          ]);
        }
        ttl = n;
      }

      const [row] = await this.db
        .insert(checkoutSessions)
        .values({
          merchantId: merchant.id,
          mode,
          source: origin.source,
          sourceRef: origin.sourceRef ?? null,
          asset,
          amountMinor: amountMinor.toString(),
          description,
          lineItems,
          orderReference,
          customerId,
          customerEmail,
          allowedMethods,
          savePaymentMethod: input.savePaymentMethod === true,
          successUrl: origin.ownReturn ? ownUrl(input.successUrl, this.env.WEB_URL) : checkUrl(input.successUrl, 'successUrl', mode),
          cancelUrl: origin.ownReturn ? ownUrl(input.cancelUrl, this.env.WEB_URL) : checkUrl(input.cancelUrl, 'cancelUrl', mode),
          metadata: checkMetadata(input.metadata),
          createdByKind: origin.createdBy.kind,
          createdById: origin.createdBy.id,
          expiresAt: new Date(Date.now() + ttl * 60_000),
        })
        .returning();
      return this.view(row, scale);
    } finally {
      stop();
    }
  }

  view(s: SessionRow, scale: number) {
    return {
      id: s.id,
      object: 'checkout.session' as const,
      mode: s.mode,
      status: s.status,
      source: s.source,
      url: this.url(s.id),
      asset: s.asset,
      amount: major(s.amountMinor, scale)!,
      description: s.description,
      lineItems: lineItemsView(s.lineItems, scale),
      orderReference: s.orderReference,
      customerId: s.customerId,
      allowedMethods: s.allowedMethods,
      savePaymentMethod: s.savePaymentMethod,
      successUrl: s.successUrl,
      cancelUrl: s.cancelUrl,
      metadata: s.metadata,
      paymentId: s.paymentId,
      lastError: s.lastErrorCode ? { code: s.lastErrorCode, message: s.lastErrorMessage } : null,
      expiresAt: s.expiresAt.toISOString(),
      createdAt: s.createdAt.toISOString(),
      completedAt: s.completedAt?.toISOString() ?? null,
    };
  }

  /** A session the merchant owns, in this mode — or the same 404 as a stranger's. */
  async row(merchantId: string, mode: KeyMode, id: string): Promise<SessionRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Checkout session not found');
    const [row] = await this.db
      .select()
      .from(checkoutSessions)
      .where(and(eq(checkoutSessions.id, id), eq(checkoutSessions.merchantId, merchantId), eq(checkoutSessions.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Checkout session not found');
    return this.expireIfDue(row);
  }

  async get(merchantId: string, mode: KeyMode, id: string) {
    const row = await this.row(merchantId, mode, id);
    return this.view(row, await this.money.assetScale(row.asset));
  }

  async list(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string; status?: string }) {
    const limit = parseLimit(q.limit);
    const status = q.status && (SESSION_STATUSES as readonly string[]).includes(q.status) ? (q.status as SessionStatus) : undefined;
    const rows = await this.db
      .select()
      .from(checkoutSessions)
      .where(
        where(
          eq(checkoutSessions.merchantId, merchantId),
          eq(checkoutSessions.mode, mode),
          status ? eq(checkoutSessions.status, status) : undefined,
          keysetWhere(checkoutSessions.createdAt, checkoutSessions.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(checkoutSessions.createdAt, checkoutSessions.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const scales = await this.scales(page.data.map((r) => r.asset));
    return { data: page.data.map((r) => this.view(r, scales.get(r.asset)!)), meta: page.meta };
  }

  /**
   * Ends an unpaid session early — the merchant's "cancel this order". A
   * session with a payment in flight cannot be pulled from under it: the
   * customer may be answering 3-D Secure right now.
   */
  async expire(merchantId: string, mode: KeyMode, id: string) {
    const row = await this.row(merchantId, mode, id);
    if (row.status === 'expired' || row.status === 'canceled') return this.view(row, await this.money.assetScale(row.asset));
    if (row.status !== 'open') {
      throw new DomainError(ErrorCode.CONFLICT, `This session is ${row.status.replace('_', ' ')} and cannot be expired`, [
        { issue: `session_${row.status}` },
      ]);
    }
    const expired = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(checkoutSessions)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(and(eq(checkoutSessions.id, row.id), eq(checkoutSessions.status, 'open')))
        .returning();
      if (!updated) return null;
      await recordMerchantEvent(tx, {
        merchantId,
        mode,
        type: 'checkout.session.expired',
        objectId: updated.id,
        data: { id: updated.id, orderReference: updated.orderReference, reason: 'expired_by_merchant' },
      });
      return updated;
    });
    if (!expired) return this.get(merchantId, mode, id);
    return this.view(expired, await this.money.assetScale(expired.asset));
  }

  /** The job's sweep: open sessions past their time. Returns how many expired. */
  async expireDue(now = new Date()): Promise<number> {
    const due = await this.db
      .select({ id: checkoutSessions.id })
      .from(checkoutSessions)
      .where(and(eq(checkoutSessions.status, 'open'), lt(checkoutSessions.expiresAt, now)))
      .limit(200);
    let n = 0;
    for (const { id } of due) {
      const [row] = await this.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, id));
      if (row && (await this.expireIfDue(row, now)).status === 'expired') n++;
    }
    return n;
  }

  /**
   * Expired on read as well as by the job, so a customer who opens a stale link
   * a second after it lapsed is told so — not offered a pay button that fails.
   */
  async expireIfDue(row: SessionRow, now = new Date()): Promise<SessionRow> {
    if (row.status !== 'open' || row.expiresAt > now) return row;
    const expired = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(checkoutSessions)
        .set({ status: 'expired', updatedAt: now })
        .where(and(eq(checkoutSessions.id, row.id), eq(checkoutSessions.status, 'open'), lt(checkoutSessions.expiresAt, now)))
        .returning();
      if (!updated) return null;
      await recordMerchantEvent(tx, {
        merchantId: row.merchantId,
        mode: row.mode,
        type: 'checkout.session.expired',
        objectId: row.id,
        data: { id: row.id, orderReference: row.orderReference, reason: 'timed_out' },
      });
      return updated;
    });
    if (expired) return expired;
    const [current] = await this.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, row.id));
    return current;
  }

  /** Latest payment attempts for a session, newest first — the hosted page shows the last one. */
  async attempts(sessionId: string) {
    return this.db
      .select()
      .from(payments)
      .where(eq(payments.sessionId, sessionId))
      .orderBy(desc(payments.createdAt))
      .limit(10);
  }

  async scales(assets: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const a of new Set(assets)) out.set(a, await this.money.assetScale(a));
    return out;
  }

  /** Sessions still open for a link or button — used to refuse a link past its uses. */
  async openCount(sourceRef: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<string>`count(*)::text` })
      .from(checkoutSessions)
      .where(and(eq(checkoutSessions.sourceRef, sourceRef), inArray(checkoutSessions.status, ['open', 'processing', 'requires_action'])));
    return Number(row?.n ?? 0);
  }
}

/** A merchant that may take a payment in this mode — or the reason it may not. */
export function assertCanTakePayments(merchant: MerchantRow, mode: KeyMode): void {
  if (merchant.status !== 'active') {
    throw new DomainError(ErrorCode.FORBIDDEN, 'This business is suspended and cannot take payments.', [
      { issue: 'merchant_inactive' },
    ]);
  }
  if (mode === 'live' && !merchant.liveEnabledAt) {
    throw new DomainError(ErrorCode.KYB_REQUIRED, 'Live payments start once the business is verified.', [
      { issue: 'live_not_enabled' },
    ]);
  }
}

/** Between 0.50 and 1,000,000 in the asset (§3f's minimum keeps a card payment's net non-negative). */
export function assertChargeable(amountMinor: bigint, scale: number, asset: string, field = 'amount'): void {
  const min = minimumCharge(scale);
  if (amountMinor < min) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `The smallest payment is ${major(min, scale)} ${asset}`, [
      { field, issue: 'below_minimum' },
    ]);
  }
  if (amountMinor > toMinor(MAX_AMOUNT_MAJOR, scale)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `The largest payment is ${MAX_AMOUNT_MAJOR} ${asset}`, [
      { field, issue: 'above_maximum' },
    ]);
  }
}

function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim().length > max) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be 1–${max} characters`, [{ field, issue: 'malformed' }]);
  }
  return raw.trim();
}
