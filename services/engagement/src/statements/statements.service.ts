import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, limitedList } from '@finfusion/dto';
import { coa } from '@finfusion/ledger-kit';
import { DB, type EngagementDb } from '../db/db.module.js';
import { statements, type StatementKind, type StatementRow } from '../db/schema.js';
import { loadEngagementEnv } from '../config/env.js';
import { MoneyClient } from '../clients/money.client.js';
import { KycClient, tierAtLeast } from '../clients/kyc.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { S3Client } from '../storage/s3.client.js';
import { EngagementMetrics } from '../metrics/engagement.metrics.js';
import { isUuid, text } from '../common/query.js';
import { csvCell } from '../agents/agent-reports.service.js';
import { randomDigits } from '../crypto/secrets.js';
import { maskName } from '../agents/views.js';
import { renderMonthlyStatement, renderProofOfFunds, renderTaxSummary } from './statement-pdf.js';
import { describeEntry, formatMinor, monthBounds, pktDate, recentMonths, taxBucket, taxYearBounds, taxYearOf } from './statements.math.js';

export interface StatementView {
  id: string;
  kind: StatementKind;
  asset: string;
  period: string;
  periodStart: string;
  periodEnd: string;
  opening: string;
  closing: string;
  moneyIn: string;
  moneyOut: string;
  lines: number;
  purpose: string | null;
  addressee: string | null;
  verificationCode: string | null;
  fileName: string;
  size: number;
  createdAt: string;
  downloadPath: string;
}

function asset(raw: unknown): string {
  const a = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{2,10}$/.test(a)) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'asset must be a currency code, like PKR', [{ field: 'asset', issue: 'malformed' }]);
  return a;
}

/**
 * Statements (M07, P7.4; web #63, mobile #49): the monthly e-statement per
 * wallet, the tax-year summary (PDF and CSV), and a proof-of-funds letter with
 * a code anyone can check.
 *
 * Every figure is read from the ledger when the document is made — the
 * statement from `/internal/ledger/statement` for the wallet's available
 * account, the summary and the letter from `/internal/ledger/wallet-summary`
 * across its sub-accounts — so a statement can never disagree with the
 * ledger it describes. The documents are kept in object storage; this table
 * keeps their headline numbers.
 */
@Injectable()
export class StatementsService {
  private readonly env = loadEngagementEnv();

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly money: MoneyClient,
    private readonly kyc: KycClient,
    private readonly profile: ProfileClient,
    private readonly s3: S3Client,
    @Optional() private readonly metrics?: EngagementMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private async holder(userId: string): Promise<string> {
    const names = await this.profile.displayNames([userId]);
    return names[userId] ?? 'FinFusion customer';
  }

  /** `GET /statements` — what you made, and what you can make. */
  async list(userId: string, now = new Date()) {
    const page = limitedList(await this.db.select().from(statements).where(eq(statements.userId, userId)).orderBy(desc(statements.createdAt)).limit(101), 100);
    const fy = taxYearOf(now);
    const scales = new Map<string, number>();
    for (const a of new Set(page.data.map((r) => r.asset))) scales.set(a, await this.money.assetScale(a).catch(() => scaleGuess(a)));
    return {
      data: page.data.map((r) => this.view(r, scales.get(r.asset) ?? 2)),
      meta: page.meta,
      months: recentMonths(now, 12),
      taxYears: [fy, fy - 1, fy - 2].map((y) => ({ year: y, ...pick(taxYearBounds(y)) })),
    };
  }

  /** `POST /statements/generate` — one month of one wallet; the current month is "to date". */
  async generateMonthly(
    userId: string,
    input: { asset?: unknown; month?: unknown },
    now = new Date(),
    source: 'request' | 'monthly_run' = 'request',
  ): Promise<StatementView> {
    const a = asset(input.asset);
    const { period, from, to: monthEnd } = monthBounds(input.month);
    if (from > now) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That month has not started yet.', [{ field: 'month', issue: 'future' }]);
    const partial = monthEnd > now;
    const to = partial ? now : monthEnd;
    const scale = await this.money.assetScale(a);
    const st = await this.money.statement(coa.user(userId, a, 'AVAILABLE').code, from, to);
    const holder = await this.holder(userId);
    const pdf = renderMonthlyStatement({ holder, asset: a, scale, period, from, to, partial, statement: st });
    return this.store(userId, {
      source,
      kind: 'monthly',
      asset: a,
      period,
      periodStart: from,
      periodEnd: to,
      openingMinor: st.openingMinor,
      closingMinor: st.closingMinor,
      creditsMinor: st.creditsMinor,
      debitsMinor: st.debitsMinor,
      lineCount: st.count,
      fileName: `finfusion-statement-${a}-${period}.pdf`,
      pdf,
      scale,
    });
  }

  /** The tax-year figures, shared by the PDF and the CSV. */
  private async taxFigures(userId: string, input: { asset?: unknown; year?: unknown }, now: Date) {
    const a = asset(input.asset);
    const fy = taxYearBounds(input.year);
    if (fy.from > now) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That tax year has not started yet.', [{ field: 'year', issue: 'future' }]);
    const to = fy.to > now ? now : fy.to;
    const scale = await this.money.assetScale(a);
    const [summary, available] = await Promise.all([
      this.money.walletSummary(userId, a, fy.from, to),
      this.money.statement(coa.user(userId, a, 'AVAILABLE').code, fy.from, to),
    ]);
    const buckets = new Map<string, { name: string; inMinor: bigint; outMinor: bigint }>();
    for (const t of summary.byType) {
      const name = taxBucket(t.type, t.direction);
      const b = buckets.get(name) ?? { name, inMinor: 0n, outMinor: 0n };
      if (t.direction === 'CR') b.inMinor += BigInt(t.totalMinor);
      else b.outMinor += BigInt(t.totalMinor);
      buckets.set(name, b);
    }
    const order = ['Profit on savings', 'Rewards and cashback', 'Business income paid to you', 'Welcome funds', 'Loans received', 'Loan repayments', 'Fees paid', 'Other money in', 'Other money out', 'Moves inside your wallet'];
    const sorted = [...buckets.values()].sort((x, y) => order.indexOf(x.name) - order.indexOf(y.name));
    return { a, fy, to, scale, buckets: sorted, available, holdings: summary.bySub };
  }

  /** `POST /statements/tax-summary` — the tax year as a PDF. */
  async taxSummary(userId: string, input: { asset?: unknown; year?: unknown }, now = new Date()): Promise<StatementView & { buckets: Array<{ name: string; in: string; out: string }> }> {
    const f = await this.taxFigures(userId, input, now);
    const pdf = renderTaxSummary({
      holder: await this.holder(userId),
      asset: f.a,
      scale: f.scale,
      period: f.fy.period,
      label: f.fy.label,
      buckets: f.buckets,
      openingMinor: f.available.openingMinor,
      closingMinor: f.available.closingMinor,
      holdings: f.holdings,
    });
    const view = await this.store(userId, {
      kind: 'tax_summary',
      asset: f.a,
      period: f.fy.period,
      periodStart: f.fy.from,
      periodEnd: f.to,
      openingMinor: f.available.openingMinor,
      closingMinor: f.available.closingMinor,
      creditsMinor: f.available.creditsMinor,
      debitsMinor: f.available.debitsMinor,
      lineCount: f.available.count,
      fileName: `finfusion-tax-summary-${f.a}-${f.fy.period}.pdf`,
      pdf,
      scale: f.scale,
    });
    return { ...view, buckets: f.buckets.map((b) => ({ name: b.name, in: formatMinor(b.inMinor, f.scale), out: formatMinor(b.outMinor, f.scale) })) };
  }

  /** `GET /statements/tax-summary.csv` — the same figures, for a spreadsheet: the buckets, then every line. */
  async taxSummaryCsv(userId: string, input: { asset?: unknown; year?: unknown }, now = new Date()): Promise<{ csv: string; fileName: string }> {
    const f = await this.taxFigures(userId, input, now);
    const fmt = (v: bigint | string) => formatMinor(v, f.scale).replace(/,/g, '');
    const rows: string[][] = [
      ['section', 'name', 'money_in', 'money_out', 'asset'],
      ...f.buckets.map((b) => ['summary', b.name, fmt(b.inMinor), fmt(b.outMinor), f.a]),
      ['summary', 'Available at start', fmt(f.available.openingMinor), '', f.a],
      ['summary', 'Available at end', fmt(f.available.closingMinor), '', f.a],
      [],
      ['date_pkt', 'description', 'money_in', 'money_out', 'asset'],
      ...f.available.lines.map((l) => [
        l.createdAt,
        describeEntry(l.type, l.direction),
        l.direction === 'CR' ? fmt(l.amountMinor) : '',
        l.direction === 'DR' ? fmt(l.amountMinor) : '',
        f.a,
      ]),
    ];
    return {
      csv: rows.map((r) => r.map((c) => csvCell(c)).join(',')).join('\r\n') + '\r\n',
      fileName: `finfusion-tax-summary-${f.a}-${f.fy.period}.csv`,
    };
  }

  /**
   * `POST /statements/proof-of-funds` — a letter of what you hold today, for a
   * verified customer only, with a reference anyone can check at
   * `/statements/verify/:code` (or the web page it links to).
   */
  async proofOfFunds(userId: string, input: { asset?: unknown; purpose?: unknown; addressee?: unknown }, now = new Date()): Promise<StatementView> {
    const a = asset(input.asset);
    if (!tierAtLeast(await this.kyc.tierOf(userId), 'tier1')) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Verify your identity (KYC) to get a proof-of-funds letter.', [{ issue: 'kyc_required' }]);
    }
    const purpose = text(input.purpose, 'purpose', 120, { optional: true });
    const addressee = text(input.addressee, 'addressee', 120, { optional: true });
    const scale = await this.money.assetScale(a);
    const summary = await this.money.walletSummary(userId, a, new Date(0), now);
    const available = BigInt(summary.bySub.find((s) => s.sub === 'AVAILABLE')?.balanceMinor ?? '0');
    const savings = summary.bySub.filter((s) => s.sub.startsWith('SAVINGS')).reduce((t, s) => t + BigInt(s.balanceMinor), 0n);
    const first = summary.bySub.map((s) => s.firstAt).sort()[0];
    const code = `PF-${randomDigits(4)}-${randomDigits(4)}`;
    const pdf = renderProofOfFunds({
      holder: await this.holder(userId),
      asset: a,
      scale,
      asOf: now,
      availableMinor: available,
      savingsMinor: savings,
      since: first ? pktDate(new Date(first)) : null,
      purpose,
      addressee,
      verificationCode: code,
      verifyUrl: `${this.env.WEB_URL}/verify/${code}`,
    });
    return this.store(userId, {
      kind: 'proof_of_funds',
      asset: a,
      period: pktDate(now),
      periodStart: first ? new Date(first) : new Date(now.getTime() - 1000),
      periodEnd: now,
      openingMinor: '0',
      closingMinor: (available + savings).toString(),
      creditsMinor: available.toString(),
      debitsMinor: savings.toString(),
      lineCount: 0,
      purpose,
      addressee,
      verificationCode: code,
      fileName: `finfusion-proof-of-funds-${a}-${pktDate(now)}.pdf`,
      pdf,
      scale,
    });
  }

  /** `GET /statements/verify/:code` — public: is this letter real, and what did it say? Never more than the letter itself showed. */
  async verify(codeRaw: string) {
    const code = codeRaw.trim().toUpperCase();
    if (!/^PF-\d{4}-\d{4}$/.test(code)) throw new DomainError(ErrorCode.NOT_FOUND, 'No letter has that reference.');
    const [row] = await this.db.select().from(statements).where(eq(statements.verificationCode, code)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'No letter has that reference.');
    const scale = await this.money.assetScale(row.asset).catch(() => scaleGuess(row.asset));
    return {
      valid: true,
      reference: code,
      holder: maskName(await this.holder(row.userId)),
      asset: row.asset,
      total: formatMinor(row.closingMinor, scale),
      asOf: row.periodEnd.toISOString(),
      addressee: row.addressee,
    };
  }

  /** `GET /statements/:id/download` — the PDF, for its owner only. */
  async file(userId: string, id: string): Promise<{ body: Buffer; filename: string; contentType: string }> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Statement not found');
    const [row] = await this.db.select().from(statements).where(and(eq(statements.id, id), eq(statements.userId, userId))).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Statement not found');
    const body = await this.s3.get(row.fileKey);
    if (!body) throw new DomainError(ErrorCode.NOT_FOUND, 'Statement not found');
    return { body, filename: row.fileName, contentType: 'application/pdf' };
  }

  private async store(
    userId: string,
    d: {
      source?: 'request' | 'monthly_run';
      kind: StatementKind;
      asset: string;
      period: string;
      periodStart: Date;
      periodEnd: Date;
      openingMinor: string;
      closingMinor: string;
      creditsMinor: string;
      debitsMinor: string;
      lineCount: number;
      purpose?: string | null;
      addressee?: string | null;
      verificationCode?: string;
      fileName: string;
      pdf: Buffer;
      scale: number;
    },
  ): Promise<StatementView> {
    this.metrics?.statements.inc({ kind: d.kind, source: d.source ?? 'request' });
    const id = randomUUID();
    const key = `engagement/statements/${userId}/${id}.pdf`;
    await this.s3.put(key, d.pdf, 'application/pdf');
    const values = {
      id,
      userId,
      kind: d.kind,
      asset: d.asset,
      period: d.period,
      periodStart: d.periodStart,
      periodEnd: d.periodEnd,
      openingMinor: d.openingMinor,
      closingMinor: d.closingMinor,
      creditsMinor: d.creditsMinor,
      debitsMinor: d.debitsMinor,
      lineCount: d.lineCount,
      purpose: d.purpose ?? null,
      addressee: d.addressee ?? null,
      verificationCode: d.verificationCode ?? null,
      fileKey: key,
      fileName: d.fileName,
      sizeBytes: d.pdf.length,
    };
    let row: StatementRow | undefined;
    if (d.kind === 'proof_of_funds') {
      [row] = await this.db.insert(statements).values(values).returning();
    } else {
      // A month or a tax year made again replaces its document.
      [row] = await this.db
        .insert(statements)
        .values(values)
        .onConflictDoUpdate({
          target: [statements.userId, statements.kind, statements.asset, statements.period],
          targetWhere: sql`kind IN ('monthly','tax_summary')`,
          set: {
            periodStart: values.periodStart,
            periodEnd: values.periodEnd,
            openingMinor: values.openingMinor,
            closingMinor: values.closingMinor,
            creditsMinor: values.creditsMinor,
            debitsMinor: values.debitsMinor,
            lineCount: values.lineCount,
            fileKey: values.fileKey,
            fileName: values.fileName,
            sizeBytes: values.sizeBytes,
            createdAt: new Date(),
          },
        })
        .returning();
    }
    return this.view(row, d.scale);
  }

  private view(r: StatementRow, scale: number): StatementView {
    return {
      id: r.id,
      kind: r.kind,
      asset: r.asset,
      period: r.period,
      periodStart: r.periodStart.toISOString(),
      periodEnd: r.periodEnd.toISOString(),
      opening: formatMinor(r.openingMinor, scale).replace(/,/g, ''),
      closing: formatMinor(r.closingMinor, scale).replace(/,/g, ''),
      moneyIn: formatMinor(r.creditsMinor, scale).replace(/,/g, ''),
      moneyOut: formatMinor(r.debitsMinor, scale).replace(/,/g, ''),
      lines: r.lineCount,
      purpose: r.purpose,
      addressee: r.addressee,
      verificationCode: r.verificationCode,
      fileName: r.fileName,
      size: r.sizeBytes,
      createdAt: r.createdAt.toISOString(),
      downloadPath: `/api/v1/statements/${r.id}/download`,
    };
  }
}

/** A fallback when the asset catalogue cannot be reached: two places, or the well-known exceptions. */
function scaleGuess(asset: string): number {
  return ['BTC', 'ETH'].includes(asset) ? 8 : asset === 'USDT' ? 6 : ['JPY'].includes(asset) ? 0 : asset === 'KWD' ? 3 : 2;
}

function pick(b: { period: string; label: string }) {
  return { period: b.period, label: b.label };
}
