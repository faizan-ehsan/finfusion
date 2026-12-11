import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import {
  customers,
  merchantEvents,
  orders,
  PAYMENT_METHODS,
  PAYMENT_SOURCES,
  PAYMENT_STATUSES,
  payments,
  type KeyMode,
  type PaymentSource,
} from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { SandboxClock } from './sandbox-clock.js';
import { RefundsService } from './refunds.service.js';
import { customerView } from './customers.service.js';
import { eventView, MERCHANT_EVENT_TYPES } from './events.js';
import { isUuid, keysetOrder, keysetPage, keysetWhere, major, where } from './common.js';
import { paymentView } from './views.js';

const DAY_MS = 86_400_000;
/** The windows the dashboard offers. Anything else is refused rather than silently widened. */
export const OVERVIEW_DAYS = [7, 30, 90] as const;

function parseSource(raw: string | undefined): PaymentSource | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!(PAYMENT_SOURCES as readonly string[]).includes(raw)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `source must be one of: ${PAYMENT_SOURCES.join(', ')}`, [{ field: 'source', issue: 'malformed' }]);
  }
  return raw as PaymentSource;
}

/** A UTC calendar day, `YYYY-MM-DD`, as the instant it starts. */
function parseDay(raw: string, field: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a date such as 2026-10-01`, [{ field, issue: 'malformed' }]);
  }
  return d;
}

/**
 * `from`–`to` as UTC days, both inclusive, returned as a half-open instant range
 * `[from 00:00, to + 1 day 00:00)` — so "to 2026-10-15" includes the whole of
 * the 15th, which is what a person picking that date means.
 */
export function parseDayRange(fromRaw: string | undefined, toRaw: string | undefined): { from?: Date; to?: Date } {
  const from = fromRaw ? parseDay(fromRaw, 'from') : undefined;
  const to = toRaw ? new Date(parseDay(toRaw, 'to').getTime() + DAY_MS) : undefined;
  if (from && to && to <= from) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'to must not be before from', [{ field: 'to', issue: 'before_from' }]);
  }
  return { from, to };
}

interface OverviewRow {
  asset: string;
  day: string;
  status: string;
  n: number | string;
  amount: string;
  fee: string;
  net: string;
  refunded: string;
}

/**
 * Reads over payments and the event log — the portal's payments table and
 * detail page, and the server API's `GET /payments`, `GET /events`.
 */
@Injectable()
export class PaymentQueriesService {
  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly refunds: RefundsService,
    private readonly clock: SandboxClock,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async list(
    merchantId: string,
    mode: KeyMode,
    q: {
      limit?: string;
      cursor?: string;
      status?: string;
      method?: string;
      customerId?: string;
      search?: string;
      /** P6.10: where the payment came from — `pos` is the till's history (screen #14). */
      source?: string;
      /** P6.10: UTC days, inclusive — the payments table's date filter (screen #5). */
      from?: string;
      to?: string;
    },
  ) {
    const limit = parseLimit(q.limit);
    const status = q.status && (PAYMENT_STATUSES as readonly string[]).includes(q.status) ? (q.status as (typeof PAYMENT_STATUSES)[number]) : undefined;
    const method = q.method && (PAYMENT_METHODS as readonly string[]).includes(q.method) ? (q.method as (typeof PAYMENT_METHODS)[number]) : undefined;
    const source = parseSource(q.source);
    const { from, to } = parseDayRange(q.from, q.to);
    const search = q.search?.trim().slice(0, 100);
    const rows = await this.db
      .select()
      .from(payments)
      .where(
        where(
          eq(payments.merchantId, merchantId),
          eq(payments.mode, mode),
          status ? eq(payments.status, status) : undefined,
          method ? eq(payments.method, method) : undefined,
          source ? eq(payments.source, source) : undefined,
          from ? gte(payments.createdAt, from) : undefined,
          to ? lt(payments.createdAt, to) : undefined,
          q.customerId && isUuid(q.customerId) ? eq(payments.customerId, q.customerId) : undefined,
          search
            ? sql`(${payments.orderReference} ILIKE ${'%' + search + '%'} OR ${payments.description} ILIKE ${'%' + search + '%'} OR ${payments.id}::text = ${search} OR ${payments.cardLast4} = ${search})`
            : undefined,
          keysetWhere(payments.createdAt, payments.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(payments.createdAt, payments.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const scales = new Map<string, number>();
    for (const a of new Set(page.data.map((r) => r.asset))) scales.set(a, await this.money.assetScale(a));
    return { data: page.data.map((p) => paymentView(p, scales.get(p.asset)!)), meta: page.meta };
  }

  /**
   * The dashboard's figures (portal screen #2), per currency, over the last
   * `days` UTC days including today: what was taken, how many payments, the
   * success rate, fees, net and refunds; a day-by-day series with **every day
   * present** (a gap in a chart reads as missing data, not as a day without
   * sales); the split by method and by source; new customers; the latest five
   * payments.
   *
   * Volume is succeeded payments by the day they were made. Refunds are what
   * has been refunded of those payments so far — so a payment refunded today
   * still counts on the day it was taken, which is the day the business made
   * the sale.
   */
  async overview(merchantId: string, mode: KeyMode, q: { days?: string }, now = new Date()) {
    const days = q.days === undefined || q.days === '' ? 30 : Number(q.days);
    if (!(OVERVIEW_DAYS as readonly number[]).includes(days)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `days must be one of: ${OVERVIEW_DAYS.join(', ')}`, [{ field: 'days', issue: 'malformed' }]);
    }
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const from = new Date(today - (days - 1) * DAY_MS);
    const since = from.toISOString();
    const dayKeys = Array.from({ length: days }, (_, i) => new Date(from.getTime() + i * DAY_MS).toISOString().slice(0, 10));

    const [rows, splits, [fresh], recent] = await Promise.all([
      this.db.execute(sql`
        SELECT asset, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, status,
          count(*)::int AS n,
          COALESCE(sum(amount_minor), 0)::text AS amount,
          COALESCE(sum(fee_minor), 0)::text AS fee,
          COALESCE(sum(net_minor), 0)::text AS net,
          COALESCE(sum(refunded_minor), 0)::text AS refunded
        FROM merchant.payments
        WHERE merchant_id = ${merchantId} AND mode = ${mode} AND created_at >= ${since}::timestamptz
        GROUP BY 1, 2, 3
      `) as unknown as Promise<OverviewRow[]>,
      this.db.execute(sql`
        SELECT asset, method, source, count(*)::int AS n, COALESCE(sum(amount_minor), 0)::text AS amount
        FROM merchant.payments
        WHERE merchant_id = ${merchantId} AND mode = ${mode} AND status = 'succeeded' AND created_at >= ${since}::timestamptz
        GROUP BY 1, 2, 3
      `) as unknown as Promise<Array<{ asset: string; method: string; source: string; n: number | string; amount: string }>>,
      this.db.execute(sql`
        SELECT count(*)::int AS n FROM merchant.customers
        WHERE merchant_id = ${merchantId} AND mode = ${mode} AND created_at >= ${since}::timestamptz
      `) as unknown as Promise<Array<{ n: number | string }>>,
      this.db
        .select()
        .from(payments)
        .where(and(eq(payments.merchantId, merchantId), eq(payments.mode, mode)))
        .orderBy(desc(payments.createdAt), desc(payments.id))
        .limit(5),
    ]);

    const assets = [...new Set([...rows.map((r) => r.asset), ...splits.map((s) => s.asset)])].sort();
    const scales = new Map<string, number>();
    for (const a of new Set([...assets, ...recent.map((p) => p.asset)])) scales.set(a, await this.money.assetScale(a));

    const currencies = assets.map((asset) => {
      const scale = scales.get(asset)!;
      const mine = rows.filter((r) => r.asset === asset);
      const ok = mine.filter((r) => r.status === 'succeeded');
      const sum = (list: OverviewRow[], k: 'amount' | 'fee' | 'net' | 'refunded') => list.reduce((s, r) => s + BigInt(r[k]), 0n);
      const count = (list: OverviewRow[]) => list.reduce((s, r) => s + Number(r.n), 0);
      const succeeded = count(ok);
      const failed = count(mine.filter((r) => r.status === 'failed'));
      const tpv = sum(ok, 'amount');
      const split = splits.filter((s) => s.asset === asset);
      const group = (key: 'method' | 'source') =>
        [...new Set(split.map((s) => s[key]))].sort().map((value) => {
          const part = split.filter((s) => s[key] === value);
          return {
            [key]: value,
            payments: part.reduce((n, s) => n + Number(s.n), 0),
            tpv: major(part.reduce((v, s) => v + BigInt(s.amount), 0n), scale)!,
          };
        });
      return {
        asset,
        tpv: major(tpv, scale)!,
        payments: succeeded,
        failed,
        /** Of the payments that finished, the share that succeeded, in percent to one decimal — null with none. */
        successRate: succeeded + failed === 0 ? null : Math.round((succeeded / (succeeded + failed)) * 1000) / 10,
        averageTicket: succeeded === 0 ? null : major(tpv / BigInt(succeeded), scale),
        fees: major(sum(ok, 'fee'), scale)!,
        net: major(sum(ok, 'net'), scale)!,
        refunded: major(sum(ok, 'refunded'), scale)!,
        series: dayKeys.map((day) => {
          const d = ok.filter((r) => r.day === day);
          return { date: day, tpv: major(sum(d, 'amount'), scale)!, payments: count(d) };
        }),
        byMethod: group('method'),
        bySource: group('source'),
      };
    });

    return {
      object: 'overview' as const,
      mode,
      days,
      from: dayKeys[0],
      to: dayKeys[dayKeys.length - 1],
      currencies,
      newCustomers: Number(fresh?.n ?? 0),
      recentPayments: recent.map((p) => paymentView(p, scales.get(p.asset)!)),
    };
  }

  /** One payment with everything that hangs off it: refunds, its order, its customer. */
  async detail(merchantId: string, mode: KeyMode, id: string) {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const [p] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, id), eq(payments.merchantId, merchantId), eq(payments.mode, mode)))
      .limit(1);
    if (!p) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const scale = await this.money.assetScale(p.asset);
    const [refunds, [order], [customer]] = await Promise.all([
      this.refunds.forPayment(p.id, p.asset),
      this.db.select({ id: orders.id }).from(orders).where(eq(orders.paymentId, p.id)),
      p.customerId ? this.db.select().from(customers).where(eq(customers.id, p.customerId)) : Promise.resolve([]),
    ]);
    return {
      ...paymentView(p, scale),
      refunds,
      orderId: order?.id ?? null,
      customer: customer ? customerView(customer) : null,
      /** ADR-014 §6: a settlement "day" here, in seconds, so "T+2" is never claimed without it. */
      settlementDaySeconds: this.clock.dayLengthSeconds,
    };
  }

  async events(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string; type?: string; objectId?: string }) {
    const limit = parseLimit(q.limit);
    const type = q.type && (MERCHANT_EVENT_TYPES as readonly string[]).includes(q.type) ? q.type : undefined;
    const rows = await this.db
      .select()
      .from(merchantEvents)
      .where(
        where(
          eq(merchantEvents.merchantId, merchantId),
          eq(merchantEvents.mode, mode),
          type ? eq(merchantEvents.type, type) : undefined,
          q.objectId && isUuid(q.objectId) ? eq(merchantEvents.objectId, q.objectId) : undefined,
          keysetWhere(merchantEvents.createdAt, merchantEvents.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(merchantEvents.createdAt, merchantEvents.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    return {
      data: page.data.map(eventView),
      meta: page.meta,
    };
  }
}
