import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { coa, merchantTemplates } from '@finfusion/ledger-kit';
import { DB, type MerchantDb } from '../db/db.module.js';
import {
  debtRecoveries,
  disputes,
  merchantDebts,
  merchants,
  payments,
  refunds,
  settlements,
  type KeyMode,
} from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { SandboxClock } from '../acquiring/sandbox-clock.js';
import { enqueueEvent } from '../events/outbox.js';
import { isUuid, keysetOrder, keysetPage, keysetWhere, major, recordMerchantEvent, where } from '../acquiring/common.js';
import type { PaymentRow } from '../acquiring/views.js';
import { nextRunAt, runDay, totalRun, type SettlingPayment } from './math.js';
import { debtView, settlementView, type SettlementRow } from './views.js';
import { sandboxAvailable, sandboxDisputed } from './sandbox-balance.js';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;
/** Groups (merchant × mode × asset) taken per tick; the rest wait for the next one. */
const GROUPS_PER_TICK = 100;
/** Lines listed on a run's detail; the CSV export carries all of them. */
const DETAIL_LINES = 500;
/** Days of the schedule ahead shown on the balance. */
const UPCOMING_DAYS = 7;
/** inArray in chunks: one statement per thousand payments keeps far below Postgres's parameter limit. */
const CHUNK = 1_000;

interface Group {
  merchantId: string;
  mode: KeyMode;
  asset: string;
}

/** Some businesses only. */
export interface Scope {
  merchantIds: string[];
}

/** `AND <column> IN (...)` for a scope, or nothing. An empty scope matches nothing, not everything. */
function scopeSql(column: SQL, scope: Scope | undefined): SQL {
  if (!scope) return sql``;
  if (scope.merchantIds.length === 0) return sql`AND false`;
  return sql`AND ${column} IN (${sql.join(
    scope.merchantIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

interface BuildOptions {
  trigger: 'schedule' | 'test';
  day: number;
  /** Payments dated before this settle (and reserves dated before it release). Null: everything, now — a test run. */
  horizon: Date | null;
  /** For a test run: release reserves too, not only settle. */
  includeReserve: boolean;
  now: Date;
}

/**
 * Settlement (M06 "T+n scheduler, reserve %"; ADR-014 §1, §5–§7; S23, S24).
 *
 * ## One run per business, per currency, per day
 *
 * A run takes every payment of that business, in that mode and currency, whose
 * T+2 falls on or before today — "paid on Monday, settled on Wednesday" — and
 * every reserve whose 90 days have come. The sandbox day is 60 seconds, so T+2
 * is two minutes and the demo can watch it happen. Migration 0008's partial
 * unique index makes a second scheduled run for the same day impossible, not
 * merely unlikely; a test-mode run can also be started by hand.
 *
 * ## Decided under a lock, then posted
 *
 * The run is *built* in one transaction: the payments are locked, each one's
 * pending remainder is taken as what it settles (ADR-014 §5 — what refunds and
 * freezes drew is already gone from it), reserves past their date are taken,
 * open debts are repaid first (losses before fees, oldest first), and the run's
 * totals are stored under the CHECKs that hold them to the contract's two
 * equations. Only then are S23 and the S24s posted — after commit, never
 * inside a transaction that could still roll back over money that moved. A
 * posting that fails leaves the run `pending` and the job tries again with the
 * same idempotency keys, so a retry can never post twice.
 *
 * A payment with a refund still in flight waits for the next run: its
 * remainders are reserved for an entry that has not posted yet, and settling
 * around it would leave the ledger and the rows disagreeing until it did.
 *
 * ## Test mode moves nothing
 *
 * A test run does everything but post (ADR-014 §7): the rows, the totals, the
 * event and the webhook are all real, so an integration can be tested end to
 * end; the money is not.
 */
@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly clock: SandboxClock,
    private readonly metrics: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private get dayMs(): number {
    return this.clock.dayLengthSeconds * 1000;
  }

  // --- The schedule -------------------------------------------------------------------------

  /**
   * The job: today's runs for every business with something due, then any run
   * still waiting to post. `scope` narrows it to some businesses — an
   * operator re-running one, or a test that must not settle the rest of a
   * shared database against a fake ledger.
   */
  async runDue(now = new Date(), scope?: Scope): Promise<{ built: number; completed: number; resumed: number }> {
    const today = runDay(now, this.dayMs);
    const horizon = nextRunAt(now, this.dayMs);
    const groups = (await this.db.execute(sql`
      SELECT DISTINCT p.merchant_id AS "merchantId", p.mode, p.asset
      FROM merchant.payments p
      WHERE p.status = 'succeeded'
        AND (
          (p.settled_at IS NULL AND p.settle_after < ${horizon.toISOString()}::timestamptz)
          OR (p.reserve_released_at IS NULL AND p.reserve_release_after < ${horizon.toISOString()}::timestamptz)
        )
        AND NOT EXISTS (
          SELECT 1 FROM merchant.settlements s
          WHERE s.merchant_id = p.merchant_id AND s.mode = p.mode AND s.asset = p.asset
            AND s.run_day = ${today} AND s.trigger = 'schedule'
        )
        ${scopeSql(sql`p.merchant_id`, scope)}
      LIMIT ${GROUPS_PER_TICK}
    `)) as unknown as Group[];

    let built = 0;
    let completed = 0;
    for (const g of groups) {
      try {
        const run = await this.build(g, { trigger: 'schedule', day: today, horizon, includeReserve: true, now });
        if (!run) continue;
        built++;
        const done = run.status === 'pending' ? await this.post(run) : run;
        if (done.status === 'completed') completed++;
      } catch (e) {
        this.logger.error(`settlement run for ${g.merchantId} ${g.mode} ${g.asset} failed to build: ${(e as Error).message}`);
      }
    }
    const resumed = await this.resumePending(now, scope);
    await this.refreshGauges(now);
    return { built, completed, resumed };
  }

  /** Runs built but not yet posted, whose next attempt is due. */
  async resumePending(now = new Date(), scope?: Scope): Promise<number> {
    const due = await this.db
      .select()
      .from(settlements)
      .where(
        where(
          eq(settlements.status, 'pending'),
          isNotNull(settlements.nextAttemptAt),
          lte(settlements.nextAttemptAt, now),
          scope ? inArray(settlements.merchantId, scope.merchantIds) : undefined,
        ),
      )
      .orderBy(asc(settlements.nextAttemptAt))
      .limit(20);
    let done = 0;
    for (const s of due) {
      const out = await this.post(s);
      if (out.status === 'completed') done++;
    }
    return done;
  }

  /**
   * Test mode: settle every test payment now, whatever its date — and release
   * the reserves too when asked — so a developer can see a settlement, its
   * statement lines and its webhook without waiting two (sandbox) days.
   */
  async testRun(merchant: MerchantRow, mode: KeyMode, input: { asset?: unknown; includeReserve?: unknown }) {
    if (mode !== 'test') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Only a test-mode settlement can be run on demand; live money settles on its schedule.', [
        { field: 'mode', issue: 'test_mode_only' },
      ]);
    }
    const asset = input.asset === undefined || input.asset === null || input.asset === '' ? null : checkAsset(input.asset);
    if (input.includeReserve !== undefined && typeof input.includeReserve !== 'boolean') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'includeReserve must be true or false', [{ field: 'includeReserve', issue: 'malformed' }]);
    }
    const includeReserve = input.includeReserve === true;
    const now = new Date();
    const assets = (
      await this.db
        .selectDistinct({ asset: payments.asset })
        .from(payments)
        .where(
          where(
            eq(payments.merchantId, merchant.id),
            eq(payments.mode, 'test'),
            eq(payments.status, 'succeeded'),
            asset ? eq(payments.asset, asset) : undefined,
            includeReserve ? or(isNull(payments.settledAt), isNull(payments.reserveReleasedAt)) : isNull(payments.settledAt),
          ),
        )
    ).map((r) => r.asset);

    const runs: SettlementRow[] = [];
    for (const a of assets.sort()) {
      const run = await this.build(
        { merchantId: merchant.id, mode: 'test', asset: a },
        { trigger: 'test', day: runDay(now, this.dayMs), horizon: null, includeReserve, now },
      );
      if (run) runs.push(run);
    }
    const views = [];
    for (const r of runs) views.push(settlementView(r, await this.money.assetScale(r.asset)));
    return { data: views, meta: { hasMore: false, nextCursor: null } };
  }

  /**
   * One run, built and stored — or null when there was nothing to settle or
   * release (everything due has a refund in flight), or today's run exists.
   */
  private async build(g: Group, opt: BuildOptions): Promise<SettlementRow | null> {
    const run = await this.db.transaction(async (tx) => {
      const settleDue: SQL = opt.horizon ? sql`${payments.settleAfter} < ${opt.horizon.toISOString()}::timestamptz` : sql`true`;
      const releaseDue: SQL = opt.horizon
        ? sql`${payments.reserveReleaseAfter} < ${opt.horizon.toISOString()}::timestamptz`
        : opt.includeReserve
          ? sql`true`
          : sql`false`;

      // Everything this run could touch, locked in id order — the order every
      // writer of a payment row takes, so two of them cannot deadlock.
      const rows = await tx
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.merchantId, g.merchantId),
            eq(payments.mode, g.mode),
            eq(payments.asset, g.asset),
            eq(payments.status, 'succeeded'),
            or(and(isNull(payments.settledAt), settleDue), and(isNull(payments.reserveReleasedAt), releaseDue)),
          ),
        )
        .orderBy(asc(payments.id))
        .for('update');
      if (rows.length === 0) return null;

      // A fresh statement, so it sees refunds committed while we waited for the locks.
      const busy = new Set<string>();
      for (const ids of chunks(rows.map((r) => r.id))) {
        const inFlight = await tx
          .select({ paymentId: refunds.paymentId })
          .from(refunds)
          .where(and(inArray(refunds.paymentId, ids), eq(refunds.status, 'processing')));
        for (const r of inFlight) busy.add(r.paymentId);
        // A dispute whose freeze or release is between the row and the ledger
        // (P6.8): the payment's remainders already say what the ledger will
        // say once it posts, so settling now could draw PENDING the entry has
        // not yet put back. It settles on the next run.
        const moving = await tx
          .select({ paymentId: disputes.paymentId })
          .from(disputes)
          .where(and(inArray(disputes.paymentId, ids), inArray(disputes.moneyState, ['freezing', 'releasing'])));
        for (const d of moving) busy.add(d.paymentId);
      }

      const isSettleDue = (p: PaymentRow) => p.settledAt === null && (opt.horizon === null || (p.settleAfter !== null && p.settleAfter < opt.horizon));
      const isReleaseDue = (p: PaymentRow) =>
        p.reserveReleasedAt === null &&
        (opt.horizon === null ? opt.includeReserve : p.reserveReleaseAfter !== null && p.reserveReleaseAfter < opt.horizon);
      const settling = rows.filter((p) => !busy.has(p.id) && isSettleDue(p));
      const releasing = rows.filter((p) => !busy.has(p.id) && isReleaseDue(p));
      if (settling.length === 0 && releasing.length === 0) return null;

      const debts = await tx
        .select()
        .from(merchantDebts)
        .where(
          and(
            eq(merchantDebts.merchantId, g.merchantId),
            eq(merchantDebts.mode, g.mode),
            eq(merchantDebts.asset, g.asset),
            isNull(merchantDebts.recoveredAt),
          ),
        )
        .orderBy(asc(merchantDebts.createdAt), asc(merchantDebts.id))
        .for('update');

      const totals = totalRun(
        settling.map(toSettling),
        releasing.map((p) => BigInt(p.reserveRemainingMinor)),
        debts.map((d) => ({
          id: d.id,
          kind: d.kind,
          outstandingMinor: BigInt(d.amountMinor) - BigInt(d.recoveredMinor),
          createdAt: d.createdAt,
        })),
      );

      // Live money that moves is posted after commit; a run that moves none
      // (test mode, or a day of full refunds) is complete as it is stored.
      const needsPosting = g.mode === 'live' && (totals.settledMinor > 0n || totals.reserveReleasedMinor > 0n);
      const [s] = await tx
        .insert(settlements)
        .values({
          merchantId: g.merchantId,
          mode: g.mode,
          asset: g.asset,
          runDay: String(opt.day),
          trigger: opt.trigger,
          status: needsPosting ? 'pending' : 'completed',
          paymentCount: totals.paymentCount,
          releaseCount: totals.releaseCount,
          grossMinor: totals.grossMinor.toString(),
          feesMinor: totals.feesMinor.toString(),
          reserveHeldMinor: totals.reserveHeldMinor.toString(),
          adjustmentsMinor: totals.adjustmentsMinor.toString(),
          settledMinor: totals.settledMinor.toString(),
          recoveredLossesMinor: totals.recoveredLossesMinor.toString(),
          recoveredFeesMinor: totals.recoveredFeesMinor.toString(),
          reserveReleasedMinor: totals.reserveReleasedMinor.toString(),
          netMinor: totals.netMinor.toString(),
          daySeconds: this.clock.dayLengthSeconds,
          nextAttemptAt: needsPosting ? opt.now : null,
          completedAt: needsPosting ? null : opt.now,
        })
        // The only unique index a new row can hit is today's scheduled run: it exists, so this one does not.
        .onConflictDoNothing()
        .returning();
      if (!s) return null;

      for (const ids of chunks(settling.map((p) => p.id))) {
        await tx
          .update(payments)
          .set({
            settlementId: s.id,
            // SET reads the row as it was: what was left in pending is what this run settled.
            settledMinor: sql`${payments.pendingRemainingMinor}`,
            pendingRemainingMinor: '0',
            settledAt: opt.now,
            updatedAt: opt.now,
          })
          .where(inArray(payments.id, ids));
      }
      for (const ids of chunks(releasing.map((p) => p.id))) {
        await tx
          .update(payments)
          .set({
            reserveReleaseId: s.id,
            reserveReleasedMinor: sql`${payments.reserveRemainingMinor}`,
            reserveRemainingMinor: '0',
            reserveReleasedAt: opt.now,
            updatedAt: opt.now,
          })
          .where(inArray(payments.id, ids));
      }
      for (const r of totals.recoveries) {
        await tx
          .update(merchantDebts)
          .set({
            recoveredMinor: sql`${merchantDebts.recoveredMinor} + ${r.amountMinor.toString()}::numeric`,
            recoveredAt: sql`CASE WHEN ${merchantDebts.recoveredMinor} + ${r.amountMinor.toString()}::numeric = ${merchantDebts.amountMinor} THEN ${opt.now.toISOString()}::timestamptz ELSE NULL END`,
          })
          .where(eq(merchantDebts.id, r.debtId));
        await tx.insert(debtRecoveries).values({ settlementId: s.id, debtId: r.debtId, amountMinor: r.amountMinor.toString() });
      }

      if (!needsPosting) await this.announce(tx, s);
      return s;
    });
    if (run?.status === 'completed') this.metrics.settlementsCompleted.inc({ asset: run.asset });
    return run;
  }

  /** S23, then an S24 per released reserve — each keyed by its row, so a retry replays rather than repeats. */
  private async post(s: SettlementRow): Promise<SettlementRow> {
    try {
      let entryId = s.entryId;
      if (BigInt(s.settledMinor) > 0n && !entryId) {
        const posted = await this.money.postEntry(
          merchantTemplates.settle({
            settlementId: s.id,
            merchantId: s.merchantId,
            asset: s.asset,
            amountMinor: BigInt(s.settledMinor),
            recoverLossesMinor: BigInt(s.recoveredLossesMinor),
            recoverFeesMinor: BigInt(s.recoveredFeesMinor),
          }),
        );
        entryId = posted.entryId;
        await this.db.update(settlements).set({ entryId }).where(eq(settlements.id, s.id));
      }
      const released = await this.db
        .select({ id: payments.id, minor: payments.reserveReleasedMinor })
        .from(payments)
        .where(eq(payments.reserveReleaseId, s.id))
        .orderBy(asc(payments.id));
      for (const p of released) {
        const amount = BigInt(p.minor ?? '0');
        if (amount <= 0n) continue;
        await this.money.postEntry(merchantTemplates.releaseReserve({ paymentId: p.id, merchantId: s.merchantId, asset: s.asset, amountMinor: amount }));
      }
      const done = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .update(settlements)
          .set({ status: 'completed', entryId, completedAt: new Date(), nextAttemptAt: null, lastError: null })
          .where(and(eq(settlements.id, s.id), eq(settlements.status, 'pending')))
          .returning();
        if (row) await this.announce(tx, row);
        return row ?? null;
      });
      if (done) {
        this.metrics.settlementsCompleted.inc({ asset: done.asset });
        return done;
      }
      return (await this.db.select().from(settlements).where(eq(settlements.id, s.id)))[0];
    } catch (e) {
      // Whatever it was — the ledger down, or refusing — the run stays pending
      // and is retried with the same keys. A refusal means an invariant broke
      // (pending should always cover what settles), so it is logged loudly and
      // shows in the backlog gauge until someone looks.
      const attempts = s.attempts + 1;
      // An outage backs off from seconds; a refusal will not change in seconds,
      // so it waits the longest interval at once rather than hammering the ledger.
      const refused = e instanceof DomainError;
      const wait = refused ? RETRY_MAX_MS : Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10), RETRY_MAX_MS);
      const message = (e as Error).message.slice(0, 300);
      if (refused) this.logger.error(`ledger refused settlement ${s.id}: ${message}`);
      else this.logger.warn(`settlement ${s.id} deferred (attempt ${attempts}): ${message}`);
      const [row] = await this.db
        .update(settlements)
        .set({ attempts, nextAttemptAt: new Date(Date.now() + wait), lastError: message })
        .where(eq(settlements.id, s.id))
        .returning();
      return row;
    }
  }

  /** The run is complete: tell the business's integration, and — live — the bus. */
  private async announce(tx: Executor, s: SettlementRow): Promise<void> {
    const scale = await this.money.assetScale(s.asset);
    const view = settlementView(s, scale);
    await recordMerchantEvent(tx, { merchantId: s.merchantId, mode: s.mode, type: 'settlement.completed', objectId: s.id, data: view });
    if (s.mode !== 'live') return;
    const [m] = await tx
      .select({ name: merchants.displayName, owner: merchants.ownerUserId })
      .from(merchants)
      .where(eq(merchants.id, s.merchantId));
    await enqueueEvent(tx, Topics.settlement.completed, s.id, {
      settlementId: s.id,
      merchantId: s.merchantId,
      merchantName: m.name,
      ownerUserId: m.owner,
      asset: s.asset,
      paymentCount: s.paymentCount,
      gross: view.gross,
      fees: view.fees,
      reserveHeld: view.reserveHeld,
      adjustments: view.adjustments,
      settled: view.settled,
      recovered: view.recovered.total,
      reserveReleased: view.reserveReleased,
      net: view.net,
      daySeconds: s.daySeconds,
    });
  }

  private async refreshGauges(now: Date): Promise<void> {
    const [row] = (await this.db.execute(sql`
      SELECT
        (SELECT count(*) FROM merchant.payments
          WHERE status = 'succeeded' AND settled_at IS NULL AND settle_after <= ${now.toISOString()}::timestamptz) AS backlog,
        (SELECT count(*) FROM merchant.settlements WHERE status = 'pending') AS pending
    `)) as unknown as Array<{ backlog: string; pending: string }>;
    this.metrics.settlementBacklog.set(Number(row?.backlog ?? 0));
    this.metrics.settlementRunsPending.set(Number(row?.pending ?? 0));
  }

  // --- Reading runs ---------------------------------------------------------------------------

  async list(merchantId: string, mode: KeyMode, q: { status?: string; asset?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const status = q.status === 'pending' || q.status === 'completed' ? q.status : undefined;
    const asset = q.asset && /^[A-Za-z]{3}$/.test(q.asset) ? q.asset.toUpperCase() : undefined;
    const rows = await this.db
      .select()
      .from(settlements)
      .where(
        where(
          eq(settlements.merchantId, merchantId),
          eq(settlements.mode, mode),
          status ? eq(settlements.status, status) : undefined,
          asset ? eq(settlements.asset, asset) : undefined,
          keysetWhere(settlements.createdAt, settlements.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(settlements.createdAt, settlements.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const scales = await this.scales(page.data.map((s) => s.asset));
    return { data: page.data.map((s) => settlementView(s, scales.get(s.asset)!)), meta: page.meta };
  }

  /** One run with its lines: the payments it settled, the reserves it released, the debts it repaid. */
  async get(merchantId: string, mode: KeyMode, id: string) {
    const s = await this.row(merchantId, mode, id);
    const scale = await this.money.assetScale(s.asset);
    const lines = await this.lines(s, DETAIL_LINES);
    return {
      ...settlementView(s, scale),
      payments: {
        data: lines.payments.map((p) => settledLine(p, scale)),
        total: lines.paymentTotal,
        truncated: lines.paymentTotal > lines.payments.length,
      },
      releases: {
        data: lines.releases.map((p) => releaseLine(p, scale)),
        total: lines.releaseTotal,
        truncated: lines.releaseTotal > lines.releases.length,
      },
      recoveries: lines.recoveries.map((r) => ({
        debtId: r.debtId,
        kind: r.kind,
        sourceId: r.sourceId,
        amount: major(r.amountMinor, scale)!,
      })),
    };
  }

  /**
   * Every line of a run as CSV — what an accountant reconciles against the
   * bank of record. One row per payment settled, reserve released and debt
   * repaid, and a closing total row that is the run itself.
   */
  async exportCsv(merchantId: string, mode: KeyMode, id: string): Promise<{ body: string; filename: string }> {
    const s = await this.row(merchantId, mode, id);
    const scale = await this.money.assetScale(s.asset);
    const lines = await this.lines(s, null);
    const m = (v: string | bigint | null) => major(v ?? '0', scale)!;
    const out: string[][] = [
      ['line', 'id', 'date', 'method', 'source', 'reference', 'gross', 'fee', 'reserve_held', 'adjustments', 'settled', 'reserve_released', 'recovered', 'net', 'asset'],
    ];
    for (const p of lines.payments) {
      const net = BigInt(p.netMinor);
      const settled = BigInt(p.settledMinor ?? '0');
      out.push([
        'payment', p.id, p.succeededAt?.toISOString() ?? '', p.method, p.source, p.orderReference ?? '',
        m(p.amountMinor), m(p.feeMinor), m(p.reserveMinor), m(net - settled), m(settled), '', '', '', s.asset,
      ]);
    }
    for (const p of lines.releases) {
      out.push(['reserve_release', p.id, p.succeededAt?.toISOString() ?? '', p.method, p.source, p.orderReference ?? '', '', '', '', '', '', m(p.reserveReleasedMinor), '', '', s.asset]);
    }
    for (const r of lines.recoveries) {
      out.push([r.kind, r.debtId, '', '', '', r.sourceId, '', '', '', '', '', '', m(r.amountMinor), '', s.asset]);
    }
    // The run itself: the column sums above, and what became available.
    out.push([
      'total', s.id, (s.completedAt ?? s.createdAt).toISOString(), '', '', '',
      m(s.grossMinor), m(s.feesMinor), m(s.reserveHeldMinor), m(s.adjustmentsMinor), m(s.settledMinor), m(s.reserveReleasedMinor),
      m(BigInt(s.recoveredLossesMinor) + BigInt(s.recoveredFeesMinor)), m(s.netMinor), s.asset,
    ]);
    return {
      body: `${out.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`,
      filename: `settlement-${s.asset}-${s.id.slice(0, 8)}.csv`,
    };
  }

  private async row(merchantId: string, mode: KeyMode, id: string): Promise<SettlementRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Settlement not found');
    const [s] = await this.db
      .select()
      .from(settlements)
      .where(and(eq(settlements.id, id), eq(settlements.merchantId, merchantId), eq(settlements.mode, mode)))
      .limit(1);
    if (!s) throw new DomainError(ErrorCode.NOT_FOUND, 'Settlement not found');
    return s;
  }

  private async lines(s: SettlementRow, limit: number | null) {
    const settledQ = this.db.select().from(payments).where(eq(payments.settlementId, s.id)).orderBy(asc(payments.succeededAt), asc(payments.id));
    const releasedQ = this.db.select().from(payments).where(eq(payments.reserveReleaseId, s.id)).orderBy(asc(payments.succeededAt), asc(payments.id));
    const [settledRows, releasedRows, recoveries] = await Promise.all([
      limit === null ? settledQ : settledQ.limit(limit),
      limit === null ? releasedQ : releasedQ.limit(limit),
      this.db
        .select({ debtId: debtRecoveries.debtId, amountMinor: debtRecoveries.amountMinor, kind: merchantDebts.kind, sourceId: merchantDebts.sourceId })
        .from(debtRecoveries)
        .innerJoin(merchantDebts, eq(merchantDebts.id, debtRecoveries.debtId))
        .where(eq(debtRecoveries.settlementId, s.id))
        .orderBy(asc(merchantDebts.createdAt)),
    ]);
    // The run's own counts are the totals: they were stored with the lines, in one transaction.
    return {
      payments: settledRows,
      paymentTotal: s.paymentCount,
      releases: releasedRows,
      releaseTotal: s.releaseCount,
      recoveries,
    };
  }

  // --- The balance ------------------------------------------------------------------------------

  /**
   * What the business has, per currency: available, settling, reserved,
   * frozen, owed — and when the next money settles (screen #25 BalanceCard,
   * #23's schedule).
   *
   * Live figures are the ledger's own balances. Each one is reconciled
   * against the payments behind it (ADR-014 §5: pending equals the unsettled
   * remainders of the payments that fed it, and the same for the reserve), and
   * the result is part of the answer — `ok`, `in_flight` while an entry is
   * between the row and the ledger, or `mismatch`, which is logged as an error.
   * Test figures are derived from the rows, because test mode posts nothing.
   */
  async balance(merchantId: string, mode: KeyMode, now = new Date()) {
    const assets = (
      (await this.db.execute(sql`
        SELECT asset FROM merchant.payments WHERE merchant_id = ${merchantId} AND mode = ${mode} AND status = 'succeeded'
        UNION SELECT asset FROM merchant.merchant_debts WHERE merchant_id = ${merchantId} AND mode = ${mode}
        UNION SELECT asset FROM merchant.withdrawals WHERE merchant_id = ${merchantId} AND mode = ${mode}
        ORDER BY 1
      `)) as unknown as Array<{ asset: string }>
    ).map((r) => r.asset);

    const balances = [];
    for (const asset of assets) balances.push(await this.balanceOf(merchantId, mode, asset, now));
    return {
      object: 'balance' as const,
      mode,
      daySeconds: this.clock.dayLengthSeconds,
      accelerated: this.clock.accelerated,
      /** When the next scheduled run starts — the moment anything due today settles. */
      nextRunAt: nextRunAt(now, this.dayMs).toISOString(),
      balances,
    };
  }

  private async balanceOf(merchantId: string, mode: KeyMode, asset: string, now: Date) {
    const scale = await this.money.assetScale(asset);
    const m = (v: bigint) => major(v, scale)!;
    const dayMs = this.dayMs;

    const [sums] = (await this.db.execute(sql`
      SELECT
        COALESCE(sum(pending_remaining_minor), 0) AS pending,
        COALESCE(sum(reserve_remaining_minor), 0) AS reserve
      FROM merchant.payments
      WHERE merchant_id = ${merchantId} AND mode = ${mode} AND asset = ${asset} AND status = 'succeeded'
    `)) as unknown as Array<{ pending: string; reserve: string }>;
    const expectedPending = BigInt(sums.pending);
    const expectedReserve = BigInt(sums.reserve);

    const schedule = async (column: 'settle_after' | 'reserve_release_after', amount: 'pending_remaining_minor' | 'reserve_remaining_minor', done: 'settled_at' | 'reserve_released_at') =>
      (await this.db.execute(sql`
        SELECT floor(extract(epoch FROM ${sql.raw(column)}) * 1000 / ${dayMs})::bigint AS day,
               count(*)::int AS n,
               COALESCE(sum(${sql.raw(amount)}), 0) AS amount
        FROM merchant.payments
        WHERE merchant_id = ${merchantId} AND mode = ${mode} AND asset = ${asset}
          AND status = 'succeeded' AND ${sql.raw(done)} IS NULL
        GROUP BY 1 ORDER BY 1 LIMIT ${UPCOMING_DAYS}
      `)) as unknown as Array<{ day: string; n: number; amount: string }>;
    const toSchedule = (rows: Array<{ day: string; n: number; amount: string }>) =>
      rows.map((r) => ({ on: new Date(Number(r.day) * dayMs).toISOString(), payments: Number(r.n), amount: m(BigInt(r.amount)) }));
    const [settling, releasing] = await Promise.all([
      schedule('settle_after', 'pending_remaining_minor', 'settled_at'),
      schedule('reserve_release_after', 'reserve_remaining_minor', 'reserve_released_at'),
    ]);

    const debts = await this.db
      .select()
      .from(merchantDebts)
      .where(and(eq(merchantDebts.merchantId, merchantId), eq(merchantDebts.mode, mode), eq(merchantDebts.asset, asset), isNull(merchantDebts.recoveredAt)))
      .orderBy(asc(merchantDebts.createdAt))
      .limit(50);
    const owed = debts.reduce((sum, d) => sum + BigInt(d.amountMinor) - BigInt(d.recoveredMinor), 0n);

    const [w] = (await this.db.execute(sql`
      SELECT COALESCE(sum(amount_minor), 0) AS processing FROM merchant.withdrawals
      WHERE merchant_id = ${merchantId} AND mode = ${mode} AND asset = ${asset} AND status = 'processing'
    `)) as unknown as Array<{ processing: string }>;
    const withdrawing = BigInt(w.processing);

    let available: bigint;
    let pending = expectedPending;
    let reserve = expectedReserve;
    let disputed: bigint;
    let reconciliation: Record<string, unknown> | null = null;
    if (mode === 'live') {
      const account = (bucket: 'PENDING_SETTLEMENT' | 'SETTLED' | 'RESERVE' | 'DISPUTED') => coa.merchant(merchantId, asset, bucket).code;
      [pending, available, reserve, disputed] = await Promise.all([
        this.money.balance(account('PENDING_SETTLEMENT')),
        this.money.balance(account('SETTLED')),
        this.money.balance(account('RESERVE')),
        this.money.balance(account('DISPUTED')),
      ]);
      const inFlight = await this.inFlight(merchantId, asset);
      const matches = pending === expectedPending && reserve === expectedReserve;
      const status = inFlight > 0 ? 'in_flight' : matches ? 'ok' : 'mismatch';
      if (status === 'mismatch') {
        this.logger.error(
          `ledger and payments disagree for merchant ${merchantId} ${asset}: pending ${pending} vs ${expectedPending}, reserve ${reserve} vs ${expectedReserve}`,
        );
      }
      reconciliation = {
        status,
        inFlight,
        pending: { ledger: m(pending), payments: m(expectedPending) },
        reserve: { ledger: m(reserve), payments: m(expectedReserve) },
      };
    } else {
      available = await sandboxAvailable(this.db, merchantId, asset);
      disputed = await sandboxDisputed(this.db, merchantId, asset);
    }

    const withdrawable = mode === 'live' ? clampZero(available - owed - withdrawing) : 0n;
    return {
      asset,
      source: mode === 'live' ? ('ledger' as const) : ('sandbox' as const),
      available: m(available),
      /** Live only: what the owner can move to their wallet now — available, less debts owed and withdrawals in flight. */
      withdrawable: m(withdrawable),
      pending: m(pending),
      reserve: m(reserve),
      disputed: m(disputed),
      withdrawing: m(withdrawing),
      owed: {
        total: m(owed),
        debts: debts.map((d) => debtView(d, scale)),
      },
      settling: toSchedule(settling),
      releasing: toSchedule(releasing),
      reconciliation,
      asOf: now.toISOString(),
    };
  }

  /** Entries between a row and the ledger: runs not yet posted, refunds in flight, payments whose entry posted first. */
  private async inFlight(merchantId: string, asset: string): Promise<number> {
    const [row] = (await this.db.execute(sql`
      SELECT
        (SELECT count(*) FROM merchant.settlements
          WHERE merchant_id = ${merchantId} AND mode = 'live' AND asset = ${asset} AND status = 'pending')
      + (SELECT count(*) FROM merchant.refunds r JOIN merchant.payments p ON p.id = r.payment_id
          WHERE r.merchant_id = ${merchantId} AND r.mode = 'live' AND p.asset = ${asset} AND r.status = 'processing')
      + (SELECT count(*) FROM merchant.payments
          WHERE merchant_id = ${merchantId} AND mode = 'live' AND asset = ${asset}
            AND status IN ('processing', 'requires_action') AND entry_id IS NOT NULL)
      + (SELECT count(*) FROM merchant.disputes
          WHERE merchant_id = ${merchantId} AND mode = 'live' AND asset = ${asset}
            AND money_state IN ('freezing', 'releasing')) AS n
    `)) as unknown as Array<{ n: string }>;
    return Number(row?.n ?? 0);
  }

  private async scales(assets: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const a of new Set(assets)) out.set(a, await this.money.assetScale(a));
    return out;
  }
}

function toSettling(p: PaymentRow): SettlingPayment {
  return {
    grossMinor: BigInt(p.amountMinor),
    feeMinor: BigInt(p.feeMinor),
    reserveMinor: BigInt(p.reserveMinor),
    netMinor: BigInt(p.netMinor),
    pendingRemainingMinor: BigInt(p.pendingRemainingMinor),
  };
}

function settledLine(p: PaymentRow, scale: number) {
  const net = BigInt(p.netMinor);
  const settled = BigInt(p.settledMinor ?? '0');
  return {
    paymentId: p.id,
    method: p.method,
    source: p.source,
    orderReference: p.orderReference,
    description: p.description,
    paidAt: p.succeededAt?.toISOString() ?? null,
    gross: major(p.amountMinor, scale)!,
    fee: major(p.feeMinor, scale)!,
    reserveHeld: major(p.reserveMinor, scale)!,
    adjustments: major(net - settled, scale)!,
    settled: major(settled, scale)!,
  };
}

function releaseLine(p: PaymentRow, scale: number) {
  return {
    paymentId: p.id,
    paidAt: p.succeededAt?.toISOString() ?? null,
    reserveHeld: major(p.reserveMinor, scale)!,
    released: major(p.reserveReleasedMinor ?? '0', scale)!,
  };
}

export function checkAsset(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z]{3}$/.test(raw)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'asset must be a three-letter currency code', [{ field: 'asset', issue: 'malformed' }]);
  }
  return raw.toUpperCase();
}

function clampZero(v: bigint): bigint {
  return v < 0n ? 0n : v;
}

function* chunks<T>(items: T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += CHUNK) yield items.slice(i, i + CHUNK);
}

/** RFC 4180, and a leading = + - @ neutralised so a spreadsheet does not run it as a formula. */
export function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
