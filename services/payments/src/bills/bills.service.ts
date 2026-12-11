import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
// The ledger idempotency key is not passed in — `providerPayment` derives
// `bill:<billId>` itself, so this service cannot accidentally supply a different
// one and pay the same bill twice.
import { paymentsIiTemplates, toMajor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { bills, billStatusHistory, outbox, savedBillers } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { RiskService } from '../policy/risk.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { billerPseudoUserId } from '../policy/counterparty.js';
import { feeFromBps } from '../policy/fee.policy.js';
import { loadPaymentsEnv } from '../config/env.js';
import { decodeCursor, encodeCursor, toPage, type Page } from '../common/pagination.js';
import {
  BillerGateway,
  BillerNotFoundError,
  BillerOutageError,
  type Biller,
  type SimulatedBill,
} from './biller.gateway.js';
import type { BillHistoryQueryDto, FetchBillDto, SaveBillerDto } from './bills.dto.js';

export type BillStatus = 'fetched' | 'paid' | 'failed' | 'expired';

export interface BillPayContext {
  userId: string;
  tier: string | undefined;
  hasStepUp: boolean;
}

/**
 * A bill as the API returns it.
 *
 * ## What `amount` means, once, everywhere
 *
 * `amount` is **what the biller receives** — the bill plus any late surcharge —
 * and `surcharge` says how much of that is the late portion. `fee` is the
 * platform's convenience fee on top, and `total` is what actually leaves the
 * wallet.
 *
 * This is the same meaning `bill.fetched` and `bill.paid` give the word (P4.1:
 * "surcharge already included in `amount` when past due"), and the same one
 * `pay.p2p.sent` gives it — the counterparty's number, not ours. Two definitions
 * of `amount` between the API and its own events is the kind of mismatch that
 * survives every unit test and shows the user the wrong figure exactly once, on
 * an overdue bill.
 *
 * The database stores the two parts separately, which is the right record; this
 * view sums them.
 */
export interface BillView {
  id: string;
  billerId: string;
  billerName: string;
  category: string;
  reference: string;
  customerName: string;
  period: string;
  asset: string;
  /** Bill plus surcharge, in major units — what the biller receives. */
  amount: string;
  /** The late portion of `amount`. "0.00" when not overdue. */
  surcharge: string;
  /** Platform convenience fee, charged on top of `amount`. */
  fee: string;
  /** `amount + fee` — what leaves the wallet. */
  total: string;
  dueDate: string;
  overdue: boolean;
  /**
   * The biller reports this settled elsewhere — at a counter, by direct debit,
   * by somebody else in the household. A state screen 36 has to render, and the
   * one thing auto-pay must never pay.
   */
  alreadyPaid: boolean;
  status: BillStatus;
  entryId: string | null;
  paidAt: string | null;
  createdAt: string;
  /** True when this response replayed an earlier payment rather than moving money. */
  replayed: boolean;
}

export interface BillerView extends Biller {
  /** Sandbox reference suffixes that force an outcome, published not hidden. */
  triggers?: Record<string, string>;
}

export interface SavedBillerView {
  id: string;
  billerId: string;
  billerName: string;
  category: string;
  reference: string;
  nickname: string | null;
  createdAt: string;
}

/**
 * The simulator produces amounts in the minor units of a two-decimal currency
 * (see the RANGES table in `biller.gateway.ts`). Fetching a bill in an asset of
 * a different scale would reinterpret those integers — 4,275 minor units read as
 * an 8-decimal asset is 0.00004275, not 42.75 — so the asset is checked rather
 * than trusted.
 */
const BILL_ASSET_SCALE = 2;

@Injectable()
export class BillsService {
  private readonly logger = new Logger(BillsService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly billers: BillerGateway,
    private readonly money: MoneyClient,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** `GET /billers` — the directory the biller grid renders. */
  listBillers(category?: string): BillerView[] {
    const all = this.billers.list();
    const filtered = category ? all.filter((b) => b.category === category) : all;
    // Triggers ride along with the first entry rather than needing a second
    // endpoint. A sandbox whose magic references are only in the source is a
    // sandbox nobody can drive without reading the source.
    return filtered.map((b, i) => (i === 0 ? { ...b, triggers: this.billers.triggers() } : { ...b }));
  }

  /**
   * `POST /bills/fetch` — look up a bill and record that the user looked.
   *
   * ## Fetching twice does not create two bills
   *
   * The idempotency key is `fetch:<billerId>:<reference>:<period>`, derived from
   * the bill rather than from the request, so pressing the button twice, or
   * opening the screen again tomorrow, returns the same row. Combined with
   * `UNIQUE (user_id, idempotency_key)` that is a constraint doing the work
   * rather than a read-then-write two concurrent taps could slip between.
   *
   * ## A new period supersedes the old one
   *
   * When the month rolls over the key changes, so a new row is created — and the
   * previous unpaid one is marked `expired` rather than left looking payable.
   * That is what `expired` is for: last month's electricity bill is not this
   * month's, and a list showing both as outstanding would be wrong.
   */
  async fetch(userId: string, dto: FetchBillDto): Promise<BillView> {
    const biller = this.billers.find(dto.billerId);
    if (!biller) throw new NotFoundException(`Unknown biller: ${dto.billerId}`);

    const asset = (dto.asset ?? 'USD').toUpperCase();
    const scale = await this.money.assetScale(asset);
    if (scale !== BILL_ASSET_SCALE) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Bills are issued in two-decimal currencies; ${asset} has ${scale}.`,
        [{ field: 'asset', issue: 'unsupported_scale' }],
      );
    }

    const reference = dto.reference.trim();
    const simulated = this.callBiller(() => this.billers.fetch(biller.id, reference));

    const key = fetchIdem(biller.id, reference, simulated.period);
    const existing = await this.findByKey(userId, key);
    if (existing) return this.view(existing, biller, false);

    // Supersede anything older for the same reference that was never paid.
    await this.expireStale(userId, biller.id, reference, simulated.period);

    const traceId = TraceContext.get()?.traceId ?? null;
    let row: BillRow;
    try {
      const [created] = await this.db
        .insert(bills)
        .values({
          userId,
          billerId: biller.id,
          billerName: biller.name,
          category: biller.category,
          reference,
          customerName: simulated.customerName,
          period: simulated.period,
          amountMinor: simulated.amountMinor.toString(),
          surchargeMinor: simulated.surchargeMinor.toString(),
          feeMinor: '0',
          asset,
          dueDate: simulated.dueDate,
          status: 'fetched',
          alreadyPaid: simulated.alreadyPaid,
          // Written at fetch, when the biller and reference are both known and
          // settled. `usd_minor` stays 0 until the bill is actually paid — the
          // view only counts paid bills, and a value on an unpaid row would be
          // a number waiting to be summed by mistake.
          counterpartyId: billerPseudoUserId(biller.id, reference),
          idempotencyKey: key,
          traceId,
        })
        .returning();
      row = created;
    } catch (e) {
      // A concurrent fetch of the same bill won the unique index. Its row is the
      // truth; return that rather than failing a button press.
      if (!/bills_idem_uq|duplicate key/i.test((e as Error).message)) throw e;
      const winner = await this.findByKey(userId, key);
      if (!winner) throw e;
      return this.view(winner, biller, false);
    }

    await this.db.transaction(async (tx) => {
      await tx
        .insert(billStatusHistory)
        .values({ billId: row.id, fromStatus: null, toStatus: 'fetched', reason: 'fetched' });
      await tx.insert(outbox).values({
        topic: Topics.bill.fetched,
        payload: buildEvent({
          type: Topics.bill.fetched,
          aggregateId: row.id,
          traceId: traceId ?? row.id,
          actor: userId,
          payload: {
            billId: row.id,
            userId,
            billerId: biller.id,
            category: biller.category,
            reference,
            asset,
            amount: toMajor(simulated.amountMinor + simulated.surchargeMinor, scale),
            surcharge: toMajor(simulated.surchargeMinor, scale),
            dueDate: simulated.dueDate.toISOString(),
            alreadyPaid: simulated.alreadyPaid,
          },
        }),
      });
    });

    return this.view(row, biller, false);
  }

  /**
   * `POST /bills/:id/pay` — pay a fetched bill.
   *
   * The ordering mirrors the P2P send, and for the same reasons:
   *
   *   own it → re-verify with the biller → price → risk → post → settle
   *
   * ## Why it re-fetches instead of trusting the snapshot
   *
   * The row was written when the user *looked*. Between looking and paying the
   * billing period can roll over, which is a different bill with a different
   * amount. Charging the snapshot would take money for a bill that no longer
   * exists; charging a freshly-read amount without telling anyone would take a
   * different figure than the one on screen. So it compares, and refuses.
   */
  async pay(ctx: BillPayContext, billId: string): Promise<BillView> {
    const row = await this.byId(billId);
    if (!row) throw new NotFoundException('Bill not found');
    if (row.userId !== ctx.userId) {
      // Deliberately the same message a missing bill gets, so this endpoint
      // cannot be used to discover which bill ids exist.
      throw new NotFoundException('Bill not found');
    }

    const biller = this.billers.find(row.billerId);
    if (!biller) throw new NotFoundException(`Unknown biller: ${row.billerId}`);
    const scale = await this.money.assetScale(row.asset);

    if (row.status === 'paid') return this.view(row, biller, true);
    if (row.status === 'expired') {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'This bill is for a past billing period. Fetch it again to get the current one.',
        [{ issue: 'bill_expired' }],
      );
    }
    if (row.status === 'failed') {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        row.failureReason ?? 'This bill can no longer be paid.',
        [{ issue: 'bill_failed' }],
      );
    }

    // --- Re-verify with the biller -----------------------------------------
    const fresh = this.callBiller(() => this.billers.fetch(row.billerId, row.reference));

    if (fresh.alreadyPaid) {
      // Terminal: the biller says it is settled. Paying anyway would send money
      // for nothing, and there is no version of this bill left to pay.
      await this.markFailed(row.id, 'The biller reports this bill is already paid.');
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'The biller reports this bill is already paid.',
        [{ issue: 'already_paid' }],
      );
    }

    const snapshotMinor = BigInt(row.amountMinor) + BigInt(row.surchargeMinor);
    const freshMinor = fresh.amountMinor + fresh.surchargeMinor;
    if (fresh.period !== row.period || freshMinor !== snapshotMinor) {
      await this.markExpired(row.id, `bill changed: ${row.period} -> ${fresh.period}`);
      throw new DomainError(
        ErrorCode.CONFLICT,
        'This bill has changed since you fetched it. Please fetch it again to see the current amount.',
        [{ issue: 'bill_changed' }],
      );
    }

    // --- Price --------------------------------------------------------------
    // The fee is charged on what the biller receives, surcharge included: a
    // larger payment is a larger payment, and excluding the surcharge would make
    // the fee depend on whether the user happened to be late.
    const feeMinor = feeFromBps(snapshotMinor, this.env.BILL_FEE_BPS);

    // --- Risk ---------------------------------------------------------------
    // A bill payment is money leaving to an outside party, so it passes the same
    // gate a bank transfer does. The counterparty is the billed account, keyed by
    // biller *and* reference — see `counterparty.ts` for why the pair matters.
    const decision = await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: billerPseudoUserId(row.billerId, row.reference),
      asset: row.asset,
      // The gross, not the bill: the tier limit should reflect what actually
      // leaves the wallet, fee included.
      amountMinor: snapshotMinor + feeMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'contact',
      kind: 'bill',
    });

    /*
     * `bills paid` — M04 §Observability, added in P4.8's audit.
     *
     * Labelled by category rather than by biller: "electricity payments are
     * failing" is an operational fact somebody can act on, whereas one label
     * per biller is a cardinality problem that grows with the directory.
     *
     * Counted on both outcomes, because the interesting signal is the ratio.
     * A count of successes alone cannot distinguish a quiet hour from an outage.
     */
    try {
      const view = await this.metrics.timeSend('bill', row.asset, () =>
        this.settle(row, biller, snapshotMinor, feeMinor, decision.usdMinor, scale),
      );
      this.metrics.billsPaid.inc({ category: biller.category, outcome: 'paid' });
      return view;
    } catch (e) {
      this.metrics.billsPaid.inc({ category: biller.category, outcome: 'failed' });
      throw e;
    }
  }

  /**
   * Posts S10 and marks the bill paid.
   *
   * Safe to call twice for the same bill: the ledger key is `bill:<billId>`, so
   * a second call returns the original entry rather than paying again.
   */
  private async settle(
    row: BillRow,
    biller: Biller,
    amountMinor: bigint,
    feeMinor: bigint,
    usdMinor: bigint,
    scale: number,
  ): Promise<BillView> {
    let entryId: string;
    try {
      const posted = await this.money.postEntry(
        paymentsIiTemplates.providerPayment(
          'bill',
          row.userId,
          row.asset,
          amountMinor,
          feeMinor,
          row.id,
        ),
      );
      entryId = posted.entryId;
    } catch (e) {
      if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
        // Recorded, but the bill stays `fetched` — and that is the point.
        //
        // A P2P send that fails for want of funds is over; the user starts a new
        // one. A bill is not: it still exists, it is still owed, and the obvious
        // next move is to top up and press pay again. Marking it `failed` would
        // make the row terminal and leave the user with a bill they can see and
        // cannot pay. `failed` is reserved for the biller refusing it.
        await this.note(row.id, 'fetched', `payment attempt failed: ${e.message}`);
        throw e;
      }
      // Ledger unreachable, gateway error, anything else: leave it `fetched`.
      // The money may or may not have moved, and recording "failed" would be a
      // statement we cannot support. Paying again replays the same ledger key.
      this.logger.error(`bill ${row.id} not settled: ${(e as Error).message}`);
      throw e;
    }

    const settled = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(bills)
        .set({
          status: 'paid',
          entryId,
          feeMinor: feeMinor.toString(),
          // Snapshotted here, in the same statement that makes the bill count
          // toward the limits. A row that is `paid` with a zero USD value would
          // be a payment the daily cap cannot see — the exact bug 0009 exists
          // to close.
          usdMinor: usdMinor.toString(),
          paidAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(bills.id, row.id), eq(bills.status, 'fetched')))
        .returning();

      // Someone else settled it between the post and this update. Their row is
      // the truth, and the ledger entry is the same one either way.
      if (!updated) {
        const [current] = await tx.select().from(bills).where(eq(bills.id, row.id)).limit(1);
        return current;
      }

      await tx.insert(billStatusHistory).values({
        billId: row.id,
        fromStatus: 'fetched',
        toStatus: 'paid',
        reason: `ledger entry ${entryId}`,
      });

      // Same transaction as the state change — an event that escapes without its
      // bill (or a bill with no event) is what the outbox exists to prevent.
      await tx.insert(outbox).values({
        topic: Topics.bill.paid,
        payload: buildEvent({
          type: Topics.bill.paid,
          aggregateId: row.id,
          traceId: row.traceId ?? TraceContext.get()?.traceId ?? row.id,
          actor: row.userId,
          payload: {
            billId: row.id,
            userId: row.userId,
            billerId: biller.id,
            category: biller.category,
            reference: row.reference,
            asset: row.asset,
            amount: toMajor(amountMinor, scale),
            fee: toMajor(feeMinor, scale),
            entryId,
            // Null until P4.4 gives auto-pay a rule id to put here. Explicitly
            // null rather than omitted: the contract makes it nullable, and a
            // consumer distinguishing "a person paid this" from "a rule did"
            // should not have to treat a missing key as either.
            autopayRuleId: row.autopayRuleId ?? null,
          },
        }),
      });

      return updated;
    });

    return this.view(settled, biller, false);
  }

  /** `GET /bills/history`. */
  async history(userId: string, query: BillHistoryQueryDto): Promise<Page<BillView>> {
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
    const cursor = parseBillCursor(query.cursor);

    const rows = (await this.db
      .select()
      .from(bills)
      .where(
        and(
          eq(bills.userId, userId),
          ...(query.status ? [eq(bills.status, query.status)] : []),
          ...(query.category ? [eq(bills.category, query.category)] : []),
          ...(cursor
            ? [
                or(
                  lt(bills.createdAt, new Date(cursor.createdAt)),
                  and(eq(bills.createdAt, new Date(cursor.createdAt)), lt(bills.id, cursor.id)),
                )!,
              ]
            : []),
        ),
      )
      .orderBy(desc(bills.createdAt), desc(bills.id))
      .limit(limit + 1)) as BillRow[];

    const views = rows.map((r) => this.view(r, this.billers.find(r.billerId), false));
    return toPage(views, limit, (v) => `${v.createdAt}|${v.id}`);
  }

  // --- Saved billers ---------------------------------------------------------

  async listSaved(userId: string): Promise<SavedBillerView[]> {
    const rows = await this.db
      .select()
      .from(savedBillers)
      .where(eq(savedBillers.userId, userId))
      .orderBy(desc(savedBillers.createdAt));

    return rows.map((r) => {
      const biller = this.billers.find(r.billerId);
      return {
        id: r.id,
        billerId: r.billerId,
        billerName: biller?.name ?? r.billerId,
        category: biller?.category ?? 'unknown',
        reference: r.reference,
        nickname: r.nickname,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async save(userId: string, dto: SaveBillerDto): Promise<SavedBillerView> {
    const biller = this.billers.find(dto.billerId);
    if (!biller) throw new NotFoundException(`Unknown biller: ${dto.billerId}`);
    const reference = dto.reference.trim();

    // Saving the same reference twice is a duplicate, not a second bill to pay.
    // `ON CONFLICT DO UPDATE` so re-saving with a new nickname renames it rather
    // than failing — which is what a user pressing save again means.
    const [saved] = await this.db
      .insert(savedBillers)
      .values({ userId, billerId: biller.id, reference, nickname: dto.nickname ?? null })
      .onConflictDoUpdate({
        target: [savedBillers.userId, savedBillers.billerId, savedBillers.reference],
        set: { nickname: dto.nickname ?? null },
      })
      .returning();

    const row = saved;
    return {
      id: row.id,
      billerId: row.billerId,
      billerName: biller.name,
      category: biller.category,
      reference: row.reference,
      nickname: row.nickname,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async removeSaved(userId: string, id: string): Promise<void> {
    const [deleted] = await this.db
      .delete(savedBillers)
      .where(and(eq(savedBillers.id, id), eq(savedBillers.userId, userId)))
      .returning();
    if (!deleted) throw new NotFoundException('Saved biller not found');
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Turns the gateway's errors into API errors.
   *
   * Kept distinct on purpose. "The biller is down, try shortly" and "that
   * consumer number does not exist" lead a person to do opposite things — wait,
   * or check what they typed — and collapsing both into one message would make
   * the simulator's most useful distinction invisible at the edge.
   */
  private callBiller(fn: () => SimulatedBill): SimulatedBill {
    try {
      return fn();
    } catch (e) {
      if (e instanceof BillerOutageError) {
        // 503, not 404 and not 500: the reference may be perfectly valid and the
        // right thing for the client to do is retry, which is exactly what a
        // service-unavailable tells it.
        throw new DomainError(ErrorCode.SERVICE_UNAVAILABLE, e.message, [
          { issue: 'biller_unavailable' },
        ]);
      }
      if (e instanceof BillerNotFoundError) {
        throw new DomainError(ErrorCode.NOT_FOUND, e.message, [
          { field: 'reference', issue: 'not_found_at_biller' },
        ]);
      }
      throw e;
    }
  }

  private async findByKey(userId: string, key: string): Promise<BillRow | undefined> {
    const [row] = await this.db
      .select()
      .from(bills)
      .where(and(eq(bills.userId, userId), eq(bills.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private async byId(id: string): Promise<BillRow | undefined> {
    const [row] = await this.db.select().from(bills).where(eq(bills.id, id)).limit(1);
    return row;
  }

  /** Marks earlier unpaid periods for the same reference as superseded. */
  private async expireStale(
    userId: string,
    billerId: string,
    reference: string,
    period: string,
  ): Promise<void> {
    const stale = (await this.db
      .update(bills)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(bills.userId, userId),
          eq(bills.billerId, billerId),
          eq(bills.reference, reference),
          eq(bills.status, 'fetched'),
          sql`${bills.period} < ${period}`,
        ),
      )
      .returning({ id: bills.id })) as { id: string }[];

    for (const s of stale) {
      await this.db.insert(billStatusHistory).values({
        billId: s.id,
        fromStatus: 'fetched',
        toStatus: 'expired',
        reason: `superseded by ${period}`,
      });
    }
  }

  private async markFailed(billId: string, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(bills)
        .set({ status: 'failed', failureReason: reason, updatedAt: new Date() })
        .where(and(eq(bills.id, billId), eq(bills.status, 'fetched')));
      await tx
        .insert(billStatusHistory)
        .values({ billId, fromStatus: 'fetched', toStatus: 'failed', reason });
    });
  }

  private async markExpired(billId: string, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(bills)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(and(eq(bills.id, billId), eq(bills.status, 'fetched')));
      await tx
        .insert(billStatusHistory)
        .values({ billId, fromStatus: 'fetched', toStatus: 'expired', reason });
    });
  }

  /** Records an attempt that changed nothing, so support can see it happened. */
  private async note(billId: string, status: BillStatus, reason: string): Promise<void> {
    await this.db
      .insert(billStatusHistory)
      .values({ billId, fromStatus: status, toStatus: status, reason });
  }

  private view(row: BillRow, biller: Biller | undefined, replayed: boolean): BillView {
    const scale = BILL_ASSET_SCALE;
    const amountMinor = BigInt(row.amountMinor) + BigInt(row.surchargeMinor);
    const feeMinor = BigInt(row.feeMinor);
    return {
      id: row.id,
      billerId: row.billerId,
      // The snapshot first, then the live catalogue, then the id. A retired
      // biller must not make a paid bill unreadable in history, and a renamed
      // one must not rewrite what the user approved.
      billerName: row.billerName ?? biller?.name ?? row.billerId,
      category: row.category,
      reference: row.reference,
      customerName: row.customerName,
      period: row.period,
      asset: row.asset,
      amount: toMajor(amountMinor, scale),
      surcharge: toMajor(BigInt(row.surchargeMinor), scale),
      fee: toMajor(feeMinor, scale),
      total: toMajor(amountMinor + feeMinor, scale),
      dueDate: row.dueDate.toISOString(),
      overdue: row.status !== 'paid' && row.dueDate.getTime() < Date.now(),
      alreadyPaid: row.alreadyPaid,
      status: row.status,
      entryId: row.entryId,
      paidAt: row.paidAt ? row.paidAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      replayed,
    };
  }
}

/**
 * Fetch idempotency, derived from the bill rather than the request.
 *
 * The period is in the key on purpose: it is what makes "the same bill" mean
 * this month's, so re-opening the screen returns the row you already have and a
 * new month creates a new one.
 */
const fetchIdem = (billerId: string, reference: string, period: string): string =>
  `fetch:${billerId}:${reference}:${period}`;

interface BillRow {
  id: string;
  userId: string;
  billerId: string;
  billerName: string | null;
  category: string;
  reference: string;
  customerName: string;
  period: string;
  amountMinor: string;
  surchargeMinor: string;
  feeMinor: string;
  asset: string;
  dueDate: Date;
  status: BillStatus;
  alreadyPaid: boolean;
  autopayRuleId: string | null;
  entryId: string | null;
  failureReason: string | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  paidAt: Date | null;
}

interface BillCursor {
  createdAt: string;
  id: string;
}

function parseBillCursor(raw?: string): BillCursor | null {
  const decoded = decodeCursor(raw);
  if (!decoded) return null;
  const sep = decoded.lastIndexOf('|');
  const createdAt = sep === -1 ? '' : decoded.slice(0, sep);
  const id = sep === -1 ? '' : decoded.slice(sep + 1);
  if (!createdAt || !id || Number.isNaN(Date.parse(createdAt))) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', [
      { field: 'cursor', issue: 'malformed' },
    ]);
  }
  return { createdAt, id };
}

void encodeCursor;
void ForbiddenException;
