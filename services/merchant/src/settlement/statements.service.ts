import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import type { KeyMode, PaymentMethod } from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { major } from '../acquiring/common.js';
import { hundredthsToMinor, PRICING } from '../acquiring/pricing.js';
import { checkAsset, csvCell } from './settlement.service.js';
import { renderStatementPdf } from './statement-pdf.js';

const DAY_MS = 86_400_000;
/** A statement covers at most a year: anything longer is two statements, and a request nobody can read. */
const MAX_DAYS = 366;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface StatementPeriod {
  /** First day, inclusive (UTC). */
  from: string;
  /** Last day, inclusive (UTC). */
  to: string;
}

type Row = Record<string, string | number | null>;

/**
 * Fee statements and the VAT-ready report (screen #24; M06 "fee statements,
 * VAT reports").
 *
 * ## What a statement is
 *
 * For a period, per currency: what was sold and by which method, what
 * FinFusion charged for it and gave back on refunds, what was held in reserve
 * and released, what settled, what was repaid and what was withdrawn. Every
 * figure is a sum over rows that each trace to a ledger entry; the statement
 * invents nothing and rounds nothing — it adds up minor units and formats once.
 *
 * ## What "VAT-ready" means here
 *
 * The figures a business's VAT return is built from, laid out so an accountant
 * does not have to dig: the tax the business itself invoiced (from its
 * invoices, issued in the period, by rate — the invoice date is the tax
 * point), the sales that carry no tax breakdown (checkout, links, the point of
 * sale), and FinFusion's fees — on which no tax is itemised, because the
 * ledger posts none: the fee is the flat rate and nothing else. The report
 * does not decide anyone's tax treatment; it states what was charged.
 */
@Injectable()
export class StatementsService {
  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async statement(merchant: MerchantRow, mode: KeyMode, q: { from?: string; to?: string; asset?: string }, now = new Date()) {
    const period = parsePeriod(q, now);
    const asset = q.asset ? checkAsset(q.asset) : null;
    const start = `${period.from}T00:00:00Z`;
    const end = new Date(Date.parse(`${period.to}T00:00:00Z`) + DAY_MS).toISOString();
    const inPeriod = (column: string) => sql`${sql.raw(column)} >= ${start}::timestamptz AND ${sql.raw(column)} < ${end}::timestamptz`;
    const forAsset = (column: string): SQL => (asset ? sql`AND ${sql.raw(column)} = ${asset}` : sql``);
    const exec = async (q: SQL) => (await this.db.execute(q)) as unknown as Row[];

    const [sales, other, refunds, runs, withdrawals, invoiced, invoiceCounts] = await Promise.all([
      exec(sql`
        SELECT asset, method, count(*)::int AS n, sum(amount_minor) AS gross, sum(fee_minor) AS fees, sum(reserve_minor) AS reserve
        FROM merchant.payments
        WHERE merchant_id = ${merchant.id} AND mode = ${mode} AND status = 'succeeded' AND ${inPeriod('succeeded_at')} ${forAsset('asset')}
        GROUP BY asset, method`),
      exec(sql`
        SELECT asset, count(*)::int AS n, sum(amount_minor) AS gross
        FROM merchant.payments
        WHERE merchant_id = ${merchant.id} AND mode = ${mode} AND status = 'succeeded' AND invoice_id IS NULL
          AND ${inPeriod('succeeded_at')} ${forAsset('asset')}
        GROUP BY asset`),
      exec(sql`
        SELECT p.asset, count(*)::int AS n, sum(r.amount_minor) AS amount, sum(r.fee_back_minor) AS fee_back
        FROM merchant.refunds r JOIN merchant.payments p ON p.id = r.payment_id
        WHERE r.merchant_id = ${merchant.id} AND r.mode = ${mode} AND r.status = 'succeeded'
          AND ${inPeriod('r.succeeded_at')} ${forAsset('p.asset')}
        GROUP BY p.asset`),
      exec(sql`
        SELECT asset, count(*)::int AS n, sum(settled_minor) AS settled,
               sum(recovered_losses_minor + recovered_fees_minor) AS recovered,
               sum(reserve_released_minor) AS released, sum(net_minor) AS net
        FROM merchant.settlements
        WHERE merchant_id = ${merchant.id} AND mode = ${mode} AND status = 'completed' AND ${inPeriod('completed_at')} ${forAsset('asset')}
        GROUP BY asset`),
      exec(sql`
        SELECT asset, count(*)::int AS n, sum(amount_minor) AS amount
        FROM merchant.withdrawals
        WHERE merchant_id = ${merchant.id} AND mode = ${mode} AND status = 'succeeded' AND ${inPeriod('completed_at')} ${forAsset('asset')}
        GROUP BY asset`),
      exec(sql`
        SELECT i.asset, ii.tax_rate_bps AS bps, sum(ii.subtotal_minor) AS taxable, sum(ii.tax_minor) AS tax
        FROM merchant.invoices i JOIN merchant.invoice_items ii ON ii.invoice_id = i.id
        WHERE i.merchant_id = ${merchant.id} AND i.mode = ${mode} AND i.status NOT IN ('draft', 'void')
          AND ${inPeriod('i.sent_at')} ${forAsset('i.asset')}
        GROUP BY i.asset, ii.tax_rate_bps
        ORDER BY i.asset, ii.tax_rate_bps`),
      exec(sql`
        SELECT asset, count(*)::int AS n
        FROM merchant.invoices
        WHERE merchant_id = ${merchant.id} AND mode = ${mode} AND status NOT IN ('draft', 'void') AND ${inPeriod('sent_at')} ${forAsset('asset')}
        GROUP BY asset`),
    ]);

    const assets = [
      ...new Set([sales, refunds, runs, withdrawals, invoiceCounts].flatMap((rows) => rows.map((r) => String(r.asset)))),
    ].sort();
    if (asset && !assets.includes(asset)) assets.push(asset);

    const currencies = [];
    for (const a of assets) {
      const scale = await this.money.assetScale(a);
      const m = (v: bigint) => major(v, scale)!;
      const n = (v: string | number | null | undefined) => BigInt(v ?? 0);
      const pick = (rows: Row[]) => rows.find((r) => r.asset === a);

      const byMethod = (['wallet', 'card'] as PaymentMethod[]).map((method) => {
        const r = sales.find((s) => s.asset === a && s.method === method);
        return {
          method,
          rate: rateLabel(method, scale),
          payments: Number(r?.n ?? 0),
          gross: m(n(r?.gross)),
          fees: m(n(r?.fees)),
        };
      });
      const salesOf = sales.filter((s) => s.asset === a);
      const gross = salesOf.reduce((s, r) => s + n(r.gross), 0n);
      const charged = salesOf.reduce((s, r) => s + n(r.fees), 0n);
      const held = salesOf.reduce((s, r) => s + n(r.reserve), 0n);
      const refund = pick(refunds);
      const returned = n(refund?.fee_back);
      const run = pick(runs);
      const w = pick(withdrawals);
      const o = pick(other);
      const rates = invoiced.filter((r) => r.asset === a);

      currencies.push({
        asset: a,
        sales: { payments: salesOf.reduce((s, r) => s + Number(r.n), 0), gross: m(gross), byMethod },
        refunds: { count: Number(refund?.n ?? 0), amount: m(n(refund?.amount)), feesReturned: m(returned) },
        fees: { charged: m(charged), returned: m(returned), net: m(charged - returned) },
        reserve: { held: m(held), released: m(n(run?.released)) },
        settlements: {
          runs: Number(run?.n ?? 0),
          settled: m(n(run?.settled)),
          recovered: m(n(run?.recovered)),
          reserveReleased: m(n(run?.released)),
          net: m(n(run?.net)),
        },
        withdrawals: { count: Number(w?.n ?? 0), amount: m(n(w?.amount)) },
        vat: {
          invoiced: {
            invoices: Number(pick(invoiceCounts)?.n ?? 0),
            byRate: rates.map((r) => ({ rate: percent(Number(r.bps)), taxable: m(n(r.taxable)), tax: m(n(r.tax)) })),
            taxable: m(rates.reduce((s, r) => s + n(r.taxable), 0n)),
            tax: m(rates.reduce((s, r) => s + n(r.tax), 0n)),
          },
          /** Sales with no invoice behind them: the business knows their tax treatment, the platform does not. */
          otherSales: { payments: Number(o?.n ?? 0), gross: m(n(o?.gross)) },
          /** FinFusion's fees carry no itemised tax: the ledger posts the flat rate and nothing else. */
          platformFees: { net: m(charged - returned), taxItemised: m(0n) },
        },
      });
    }

    return {
      object: 'statement' as const,
      mode,
      period,
      business: {
        name: merchant.displayName,
        legalName: merchant.legalName,
        vatNumber: merchant.vatNumber,
        country: merchant.country,
      },
      currencies,
      generatedAt: now.toISOString(),
    };
  }

  /** The same statement as rows — section, line, currency, count, amount — for a spreadsheet or an accountant's import. */
  async csv(merchant: MerchantRow, mode: KeyMode, q: { from?: string; to?: string; asset?: string }) {
    const st = await this.statement(merchant, mode, q);
    const rows: string[][] = [['section', 'line', 'asset', 'count', 'amount']];
    const add = (section: string, line: string, asset: string, count: number | '', amount: string) =>
      rows.push([section, line, asset, count === '' ? '' : String(count), amount]);
    for (const c of st.currencies) {
      add('sales', 'gross', c.asset, c.sales.payments, c.sales.gross);
      for (const b of c.sales.byMethod) {
        add('sales', `gross_${b.method}`, c.asset, b.payments, b.gross);
        add('fees', `charged_${b.method} (${b.rate})`, c.asset, b.payments, b.fees);
      }
      add('fees', 'charged', c.asset, '', c.fees.charged);
      add('fees', 'returned_on_refunds', c.asset, c.refunds.count, c.fees.returned);
      add('fees', 'net', c.asset, '', c.fees.net);
      add('refunds', 'amount', c.asset, c.refunds.count, c.refunds.amount);
      add('reserve', 'held', c.asset, '', c.reserve.held);
      add('reserve', 'released', c.asset, '', c.reserve.released);
      add('settlements', 'settled', c.asset, c.settlements.runs, c.settlements.settled);
      add('settlements', 'recovered', c.asset, '', c.settlements.recovered);
      add('settlements', 'net_available', c.asset, '', c.settlements.net);
      add('withdrawals', 'amount', c.asset, c.withdrawals.count, c.withdrawals.amount);
      for (const r of c.vat.invoiced.byRate) {
        add('vat', `invoiced_taxable_${r.rate}`, c.asset, '', r.taxable);
        add('vat', `invoiced_tax_${r.rate}`, c.asset, '', r.tax);
      }
      add('vat', 'invoiced_taxable', c.asset, c.vat.invoiced.invoices, c.vat.invoiced.taxable);
      add('vat', 'invoiced_tax', c.asset, c.vat.invoiced.invoices, c.vat.invoiced.tax);
      add('vat', 'other_sales_no_tax_breakdown', c.asset, c.vat.otherSales.payments, c.vat.otherSales.gross);
      add('vat', 'platform_fees_net', c.asset, '', c.vat.platformFees.net);
      add('vat', 'platform_fees_tax_itemised', c.asset, '', c.vat.platformFees.taxItemised);
    }
    const body = `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
    return { body, filename: `statement-${st.period.from}-to-${st.period.to}${mode === 'test' ? '-test' : ''}.csv` };
  }

  async pdf(merchant: MerchantRow, mode: KeyMode, q: { from?: string; to?: string; asset?: string }) {
    const st = await this.statement(merchant, mode, q);
    const body = renderStatementPdf(st);
    return {
      body,
      filename: `statement-${st.period.from}-to-${st.period.to}${mode === 'test' ? '-test' : ''}.pdf`,
      etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`,
    };
  }
}

export type Statement = Awaited<ReturnType<StatementsService['statement']>>;

/** `from`/`to` as UTC calendar days, inclusive; this month so far by default. */
export function parsePeriod(q: { from?: string; to?: string }, now: Date): StatementPeriod {
  const today = now.toISOString().slice(0, 10);
  const from = q.from ?? `${today.slice(0, 8)}01`;
  const to = q.to ?? today;
  for (const [field, v] of [['from', from], ['to', to]] as const) {
    if (!DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a date such as 2026-10-01`, [{ field, issue: 'malformed' }]);
    }
  }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
  if (days < 1) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'to must be on or after from', [{ field: 'to', issue: 'before_from' }]);
  if (days > MAX_DAYS) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `A statement covers at most ${MAX_DAYS} days`, [{ field: 'to', issue: 'too_long' }]);
  }
  return { from, to };
}

/** Basis points as a percentage, without trailing zeros: 1700 → "17%", 1250 → "12.5%", 0 → "0%". */
export function percent(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const frac = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''}%`;
}

/** The price list, in the statement's own words: "1.5%", "2.9% + 0.30". */
export function rateLabel(method: PaymentMethod, scale: number): string {
  const p = PRICING[method];
  const pct = percent(Number(p.bps));
  return p.fixedHundredths > 0n ? `${pct} + ${major(hundredthsToMinor(p.fixedHundredths, scale), scale)}` : pct;
}
