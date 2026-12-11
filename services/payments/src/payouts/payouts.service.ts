import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { toMajor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, payoutBatches, payoutItemEvents, payoutItems, transfers } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { KycClient } from '../clients/kyc.client.js';
import { P2pService } from '../p2p/p2p.service.js';
import { TransfersService } from '../transfers/transfers.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { safeFilename, writeCsv } from './csv.js';
import { limitedList, type Page } from '../common/pagination.js';
import {
  PayoutFileError,
  validateCsv,
  validateRows,
  type CandidateRow,
  type RejectedRow,
} from './validate.js';
import type {
  ApproveBatchDto,
  CreatePayoutBatchDto,
  CsvPayoutBatchDto,
} from './payouts.dto.js';

export type BatchStatus =
  | 'validating'
  /**
   * Retained in the Postgres enum, no longer reachable.
   *
   * A batch where every row was rejected used to be created with this status
   * and answered 201. P4.7's audit made that a 422 with per-row details, per
   * M04 §APIs, so no batch is created at all — which is the honest answer, and
   * it stops the batch list filling with rows that can never do anything.
   *
   * Left in the type and the enum rather than dropped: removing a value from a
   * Postgres enum means recreating the type and rewriting every column that
   * uses it, which is a real migration risk to delete a word. Recorded here so
   * the next reader knows it is dead rather than unhandled.
   */
  | 'invalid'
  | 'awaiting_approval'
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BatchView {
  id: string;
  status: BatchStatus;
  asset: string;
  filename: string | null;
  source: string;
  itemCount: number;
  paidCount: number;
  failedCount: number;
  skippedCount: number;
  total: string;
  paid: string;
  rejected: RejectedRow[];
  requiresApproval: boolean;
  approvedBy: string | null;
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
}

interface BatchCtx {
  userId: string;
  tier: string | undefined;
  hasStepUp: boolean;
  idempotencyKey: string;
}

/**
 * Mass payouts (M04 §4, screens 46–47).
 *
 * ## A batch is a scheduling construct
 *
 * §3d decided this in P4.2 and everything here follows from it. An item is one
 * payment — S2 to a wallet, S6/S7 to a bank — posted through the *same* service
 * a person uses to send money by hand. The batch itself posts nothing, holds
 * nothing, and owns no ledger account.
 *
 * That is why the reconciliation report can be trusted: it is built from the
 * items' own entry ids, so it cannot disagree with the ledger. A batch-level
 * posting would create a second account of the same money, and reconciling a
 * batch against its own summary proves nothing.
 *
 * ## Authorisation is per batch, execution is per item
 *
 * P04 §Security asks for step-up on a batch and optional dual approval. Both
 * are checked once, when the batch is *confirmed*. Asking for step-up per item
 * would mean 500 prompts for one payroll run, and a first-time-recipient rule
 * applied per row would block every new joiner — the batch is the thing the
 * human approved, and the items inherit that decision.
 *
 * The limits are the exception, and deliberately so: they are enforced per item
 * as the run proceeds, because they are about how much money leaves in a day
 * rather than about who authorised it. A batch that crosses a tier limit stops
 * paying and reports partial completion, which is exactly what the
 * reconciliation report is for.
 */
@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    // No `RiskService` here, deliberately. Limits and step-up are enforced
    // inside the send paths this service calls — one per item, where they
    // belong — and a second gate here would be a second opinion about the same
    // question, drifting from the first the moment either changes.
    private readonly p2p: P2pService,
    private readonly transfers: TransfersService,
    // The worker has no JWT, so the payer's tier has to be read rather than
    // inherited from a request. Same reason auto-pay needed this in P4.4.
    private readonly kyc: KycClient,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Intake ----------------------------------------------------------------

  async createFromRows(ctx: BatchCtx, dto: CreatePayoutBatchDto): Promise<BatchView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);
    const numbered = dto.rows.map((r, i) => ({
      // The API path has no file, so row numbers are 1-based over the array —
      // but still offset by one so an error message reads the same as it would
      // for a CSV, where line 1 is the header.
      rowNumber: i + 2,
      recipient: r.recipient,
      amount: r.amount,
      name: r.name,
      reference: r.reference,
    }));

    let result;
    try {
      result = validateRows(numbered, scale);
    } catch (e) {
      throw this.fileError(e);
    }
    return this.persist(ctx, {
      asset,
      source: 'api',
      filename: dto.filename ?? null,
      requireApproval: dto.requireApproval === true,
      ...result,
    });
  }

  async createFromCsv(ctx: BatchCtx, dto: CsvPayoutBatchDto): Promise<BatchView> {
    const asset = dto.asset.toUpperCase();
    const scale = await this.money.assetScale(asset);

    let result;
    try {
      result = validateCsv(dto.csv, scale, dto.mapping);
    } catch (e) {
      throw this.fileError(e);
    }
    return this.persist(ctx, {
      asset,
      source: 'csv',
      filename: dto.filename ?? null,
      requireApproval: dto.requireApproval === true,
      ...result,
    });
  }

  /**
   * Resolves recipients, writes the batch and its items, and decides what state
   * it lands in.
   *
   * Resolution happens here rather than in `validate.ts` because it needs the
   * profile service — and it happens *now* rather than at execution because
   * screen 46 has to tell somebody "row 47: no such account" before they commit
   * to paying 9,999 other people.
   */
  private async persist(
    ctx: BatchCtx,
    input: {
      asset: string;
      source: 'csv' | 'api';
      filename: string | null;
      requireApproval: boolean;
      accepted: CandidateRow[];
      rejected: RejectedRow[];
      totalMinor: bigint;
    },
  ): Promise<BatchView> {
    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) return this.view(existing);

    const rejected = [...input.rejected];
    const wallet = input.accepted.filter((r) => r.destination === 'wallet');

    // One call for every handle in the file. Ten thousand single lookups is the
    // difference between a validation pass measured in seconds and one measured
    // in minutes (P04 §Performance).
    const resolved = wallet.length
      ? await this.profiles.resolveMany([...new Set(wallet.map((r) => r.recipientRef))])
      : {};

    const payable: Array<CandidateRow & { recipientUserId: string | null; name: string | null }> = [];
    for (const row of input.accepted) {
      if (row.destination === 'bank') {
        payable.push({ ...row, recipientUserId: null });
        continue;
      }
      const hit = resolved[row.recipientRef];
      if (!hit) {
        rejected.push({
          rowNumber: row.rowNumber,
          field: 'recipient',
          value: row.recipientRef,
          error: 'No FinFusion account matches this. Check it, or use an IBAN instead.',
        });
        continue;
      }
      if (hit.userId === ctx.userId) {
        // Paying yourself is refused by `sendResolved` anyway; catching it here
        // turns a mid-run failure into a validation message the uploader sees
        // before anything is paid.
        rejected.push({
          rowNumber: row.rowNumber,
          field: 'recipient',
          value: row.recipientRef,
          error: 'This is your own account.',
        });
        continue;
      }
      payable.push({
        ...row,
        recipientUserId: hit.userId,
        name: row.name ?? hit.displayName ?? null,
      });
    }

    const totalMinor = payable.reduce((sum, r) => sum + r.amountMinor, 0n);
    const usdMinor = await this.money.usdValueMinor(input.asset, totalMinor).catch(() => 0n);
    const scale = await this.money.assetScale(input.asset);

    /*
     * A batch where nothing survived is a **422**, and no batch is created.
     *
     * M04 §APIs asks for "422 validation w/ per-row payout details", and this is
     * the case it means. The earlier version created the batch with status
     * `invalid` and answered 201, which is wrong twice over: it tells a client
     * something was created when nothing was, and it leaves a row in the batch
     * list that can never do anything.
     *
     * Partial rejection stays a 201. That is not the same situation — the batch
     * exists and will pay the rows that were fine — and returning 422 there
     * would throw away valid work over three typos in a ten-thousand-row file.
     *
     * The details carry row numbers, which is the half that makes this usable:
     * "invalid batch" is not something anybody can act on.
     */
    if (!payable.length) {
      throw new DomainError(
        ErrorCode.UNPROCESSABLE_ROWS,
        rejected.length === 1
          ? `Row ${rejected[0].rowNumber}: ${rejected[0].error}`
          : `None of the ${rejected.length} rows could be paid. See the details for each.`,
        // Capped: a 10,000-row file of nothing but errors would otherwise
        // produce a 10,000-entry error body. The first hundred are enough to
        // fix the pattern, and the count is in the message.
        rejected.slice(0, 100).map((r) => ({
          field: r.field,
          issue: r.error,
          row: r.rowNumber,
          value: r.value,
        })),
      );
    }

    const status: BatchStatus = input.requireApproval ? 'awaiting_approval' : 'queued';

    const [batch] = await this.db
      .insert(payoutBatches)
      .values({
        userId: ctx.userId,
        source: input.source,
        filename: input.filename,
        asset: input.asset,
        status,
        itemCount: payable.length,
        totalMinor: totalMinor.toString(),
        usdMinor: usdMinor.toString(),
        rejected: rejected.sort((a, b) => a.rowNumber - b.rowNumber),
        requiresApproval: input.requireApproval,
        idempotencyKey: ctx.idempotencyKey,
        traceId: TraceContext.get()?.traceId ?? null,
      })
      .returning()
      .catch(async (e: Error) => {
        if (/payout_batches_idem_uq|duplicate key/.test(e.message)) {
          const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
          if (winner) return [winner];
        }
        throw e;
      });

    const row = batch as BatchRow;
    if (row.itemCount !== payable.length) return this.view(row); // idempotent replay

    if (payable.length) {
      // Chunked because a 10,000-row single INSERT is one enormous statement
      // and one enormous transaction; 500 at a time keeps both bounded.
      for (let i = 0; i < payable.length; i += 500) {
        await this.db.insert(payoutItems).values(
          payable.slice(i, i + 500).map((r) => ({
            batchId: row.id,
            rowNumber: r.rowNumber,
            destination: r.destination,
            recipientRef: r.recipientRef,
            recipientName: r.name,
            recipientUserId: r.recipientUserId,
            asset: input.asset,
            amountMinor: r.amountMinor.toString(),
            reference: r.reference,
            // §3d: derived from the uploaded row, so re-running retries only
            // what did not post and re-uploading cannot pay anyone twice.
            idempotencyKey: `payout:${row.id}:${r.rowNumber}`,
          })),
        );
      }

      await this.db.insert(outbox).values({
        topic: Topics.payout.batchCreated,
        payload: buildEvent({
          type: Topics.payout.batchCreated,
          aggregateId: row.id,
          traceId: row.traceId ?? row.id,
          actor: ctx.userId,
          payload: {
            batchId: row.id,
            userId: ctx.userId,
            itemCount: payable.length,
            asset: input.asset,
            totalAmount: toMajor(totalMinor, scale),
            source: input.source,
          },
        }),
      });
    }

    return this.view(row);
  }

  // --- Approval --------------------------------------------------------------

  /**
   * A second person releases the batch, or refuses it.
   *
   * The approver is never the creator — the database says so as well as this
   * method, because a control that lives only in a service is one endpoint away
   * from being bypassed.
   */
  async decide(approverId: string, id: string, dto: ApproveBatchDto): Promise<BatchView> {
    const batch = await this.byId(id);
    if (!batch) throw new NotFoundException('Batch not found');

    if (batch.status !== 'awaiting_approval') {
      throw new DomainError(ErrorCode.CONFLICT, 'That batch is not waiting for approval.', [
        { issue: 'not_awaiting_approval' },
      ]);
    }
    if (batch.userId === approverId) {
      throw new DomainError(
        ErrorCode.FORBIDDEN,
        'A batch cannot be approved by the person who created it.',
        [{ issue: 'self_approval' }],
      );
    }

    if (dto.decision === 'reject') {
      await this.db
        .update(payoutBatches)
        .set({
          status: 'cancelled',
          failureReason: dto.note ?? 'Rejected at approval.',
          updatedAt: new Date(),
          completedAt: new Date(),
        })
        .where(eq(payoutBatches.id, id));
    } else {
      await this.db
        .update(payoutBatches)
        .set({
          status: 'queued',
          approvedBy: approverId,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(payoutBatches.id, id));
    }
    return this.view((await this.byId(id))!);
  }

  /** Cancels a batch before it runs, or stops one mid-run. */
  async cancel(userId: string, id: string): Promise<BatchView> {
    const batch = await this.byId(id);
    if (!batch || batch.userId !== userId) throw new NotFoundException('Batch not found');

    if (batch.status === 'completed' || batch.status === 'cancelled') {
      throw new DomainError(ErrorCode.CONFLICT, 'That batch has already finished.', [
        { issue: 'already_finished' },
      ]);
    }

    await this.db.transaction(async (tx) => {
      // Only the rows that have not been attempted. Money already paid stays
      // paid — a cancel is "stop", not "undo", and a payout cannot be recalled
      // by changing a status.
      const stopped = await tx
        .update(payoutItems)
        .set({ status: 'skipped', updatedAt: new Date() })
        .where(and(eq(payoutItems.batchId, id), eq(payoutItems.status, 'pending')))
        .returning({ id: payoutItems.id });

      // Counters derived from the rows rather than added to — see `recount`.
      // This path was already correct, but a batch whose counts come from two
      // different mechanisms is a batch where only one of them gets audited.
      await this.recount(tx, id);

      await tx
        .update(payoutBatches)
        .set({
          status: 'cancelled',
          failureReason: 'Cancelled.',
          updatedAt: new Date(),
          completedAt: new Date(),
        })
        .where(eq(payoutBatches.id, id));

      void stopped;
    });

    return this.view((await this.byId(id))!);
  }

  // --- Execution -------------------------------------------------------------

  /**
   * Runs queued batches, a chunk at a time.
   *
   * Chunked rather than "all items of one batch in a loop" because P04 asks for
   * 10,000-row batches with visible progress: a run that holds the worker for
   * the whole batch reports nothing until it finishes, and a crash in row 9,000
   * loses the fact that 8,999 were paid. Each chunk commits its own results, so
   * the progress a person is watching is real and a restart resumes where it
   * stopped.
   */
  async runDue(): Promise<{ batches: number; paid: number; failed: number }> {
    const queued = (await this.db
      .select()
      .from(payoutBatches)
      .where(sql`${payoutBatches.status} IN ('queued','processing')`)
      .orderBy(asc(payoutBatches.createdAt))
      .limit(5)) as BatchRow[];

    let paid = 0;
    let failed = 0;
    for (const batch of queued) {
      try {
        const r = await this.runChunk(batch);
        paid += r.paid;
        failed += r.failed;
      } catch (e) {
        // Per batch, not per run: one wedged batch must not stop everybody
        // else's payroll.
        this.logger.error(`payout batch ${batch.id} chunk failed: ${(e as Error).message}`);
      }
    }
    return { batches: queued.length, paid, failed };
  }

  /**
   * One chunk of one batch. Returns what it managed.
   *
   * The payer's tier is looked up **once per chunk**, not per item. It is the
   * same answer for all fifty, and asking the KYC service fifty times to hear it
   * fifty times is the N+1 that `resolveMany` exists to avoid on the intake side.
   */
  private async runChunk(batch: BatchRow): Promise<{ paid: number; failed: number }> {
    if (batch.status === 'queued') {
      await this.db
        .update(payoutBatches)
        .set({ status: 'processing', updatedAt: new Date() })
        .where(eq(payoutBatches.id, batch.id));
    }

    // Bank items already on the rail come first: they cost one read each and
    // finishing them is what lets a batch of IBANs ever reach `completed`.
    const settled = await this.settleBankItems(batch);

    const chunk = (await this.db
      .select()
      .from(payoutItems)
      .where(
        and(
          eq(payoutItems.batchId, batch.id),
          eq(payoutItems.status, 'pending'),
          // Not the ones waiting on the rail — those are handled above, and
          // paying them again would send the money twice.
          sql`${payoutItems.transferId} IS NULL`,
        ),
      )
      .orderBy(asc(payoutItems.rowNumber))
      .limit(this.env.PAYOUT_CHUNK_SIZE)) as ItemRow[];

    if (!chunk.length) {
      // Only finish when nothing at all is outstanding — including items still
      // in flight on the rail.
      const [{ n }] = (await this.db.execute<{ n: string }>(sql`
        SELECT count(*)::text AS n FROM payments.payout_items
         WHERE batch_id = ${batch.id} AND status = 'pending'
      `)) as unknown as Array<{ n: string }>;
      if (Number(n) === 0) await this.finish(batch.id);
      return { paid: settled.paid, failed: settled.failed };
    }

    const tier = await this.kyc.tierOf(batch.userId);

    let paid = settled.paid;
    let failed = settled.failed;
    for (const item of chunk) {
      const outcome = await this.payItem(batch, item, tier);
      if (outcome === 'paid') paid++;
      else if (outcome === 'failed') failed++;
    }
    return { paid, failed };
  }

  /**
   * Finishes bank items whose transfer has since settled or been returned.
   *
   * The rail owns the timing; this only reads its verdict. An item is marked
   * `paid` when the transfer reports `settled` — at which point `settleEntryId`
   * exists and the reconciliation report has something to check against the
   * ledger — and `failed` when it was returned or rejected.
   */
  private async settleBankItems(batch: BatchRow): Promise<{ paid: number; failed: number }> {
    // The query builder rather than raw SQL: `SELECT i.*` returns snake_case
    // column names, and every field this method touches afterwards is
    // camelCase. The mismatch is silent — `row.transferId` is simply
    // `undefined` — which is the worst way for it to be wrong.
    const inFlight = await this.db
      .select({ item: payoutItems, transfer: transfers })
      .from(payoutItems)
      .innerJoin(transfers, eq(transfers.id, payoutItems.transferId))
      .where(and(eq(payoutItems.batchId, batch.id), eq(payoutItems.status, 'pending')))
      .limit(200);

    let paid = 0;
    let failed = 0;
    for (const { item, transfer } of inFlight) {
      const row = item;
      if (transfer.status === 'settled' && transfer.settleEntryId) {
        // Counted only if this caller actually made the transition. Counting
        // unconditionally would make the run summary disagree with the batch
        // for exactly the races `markPaid` now refuses.
        if (
          await this.markPaid(batch, row, {
            entryId: transfer.settleEntryId,
            transferId: transfer.id,
          })
        ) {
          paid++;
        }
      } else if (['returned', 'failed', 'rejected'].includes(transfer.status)) {
        if (
          await this.markFailed(
            batch,
            row,
            transfer.failureReason ?? 'The bank transfer did not go through.',
          )
        ) {
          failed++;
        }
      }
      // Anything else is still in flight; leave it and look again next tick.
    }
    return { paid, failed };
  }

  /**
   * Pays one item through the ordinary send path.
   *
   * §3d: "each item in a batch is one payment". So this calls the *same*
   * services a person tapping Send calls — `sendResolved` for a wallet, the bank
   * rail for an IBAN — rather than posting to the ledger itself. That is what
   * makes an item appear in the activity feed, count against limits, produce a
   * receipt, and reconcile, all without a line of code here to arrange it.
   *
   * `hasStepUp: true` is inherited from the batch, which a human authorised.
   * See the class comment: the batch is the unit of authorisation.
   */
  private async payItem(
    batch: BatchRow,
    item: ItemRow,
    tier: string,
  ): Promise<'paid' | 'failed' | 'in_flight'> {
    const ctx = {
      /*
       * The payer's real tier, read from KYC — not `undefined`.
       *
       * The first version passed `undefined` because the worker has no JWT, and
       * `RiskService` reads an absent tier as `tier0`. So **every** payout item
       * was judged against a $500 daily and $2,000 monthly cap no matter who
       * sent it: a verified business running payroll would have had it refused
       * on the first few rows, and the reconciliation report would have blamed
       * the recipients.
       *
       * Nothing in the suite caught it — the tests use tier-2 contexts and the
       * fake ledger has no limits worth crossing. The live walk did, on the
       * first run, with "30-day limit of $2,000.00 would be exceeded".
       *
       * `tierOf` fails closed to `tier0`, which is the right direction: an
       * unreachable KYC service should make a batch stall on limits, not pay
       * out at a tier nobody confirmed.
       */
      userId: batch.userId,
      tier,
      hasStepUp: true,
      idempotencyKey: item.idempotencyKey,
    };

    try {
      if (item.destination === 'wallet') {
        const payment = await this.metrics.timeSend('payout', item.asset, () =>
          this.p2p.sendResolved(
          ctx,
          {
            userId: item.recipientUserId!,
            displayName: item.recipientName ?? 'FinFusion user',
            tag: null,
            avatarKey: null,
            matchedOn: 'tag',
          },
            {
              asset: item.asset,
              amountMinor: BigInt(item.amountMinor),
              note: item.reference ?? undefined,
              channel: 'contact',
              kind: 'payout',
            },
          ),
        );
        if (!payment.entryId) throw new Error('The payment did not settle.');
        // If another worker got there first the ledger has already refused the
        // duplicate posting (derived key `payout:<batchId>:<rowNumber>`), so
        // there is nothing to undo — just do not claim it as this run's work.
        if (!(await this.markPaid(batch, item, { entryId: payment.entryId, paymentId: payment.id }))) {
          return 'in_flight';
        }
      } else {
        const transfer = await this.transfers.initiate(ctx, {
          iban: item.recipientRef,
          // Instant, because a batch is many small payments and a wire's fee
          // per item would dwarf them. A caller who wants wires can send them
          // one at a time, where the fee is a visible choice.
          rail: 'instant',
          asset: item.asset,
          amount: toMajor(BigInt(item.amountMinor), await this.money.assetScale(item.asset)),
          ...(item.reference ? { note: item.reference } : {}),
        });

        /*
         * A bank item is **not paid yet**, and this is the important difference
         * from a wallet one.
         *
         * `initiate` posts S6 — the money is *held*, not sent — and the rail
         * settles later on its own clock with S7. Marking the item `paid` here
         * would claim money had reached somebody's bank the instant we asked,
         * and would put a `paid` row in the reconciliation report with no entry
         * id behind it. The schema refuses that (`payout_paid_has_entry`), which
         * is the constraint earning its place.
         *
         * So the item stays `pending`, carrying the transfer id, and
         * `settleBankItems` below finishes it when the rail does.
         */
        await this.db
          .update(payoutItems)
          .set({ transferId: transfer.id, attempts: item.attempts + 1, updatedAt: new Date() })
          .where(eq(payoutItems.id, item.id));
        return 'in_flight';
      }
      return 'paid';
    } catch (e) {
      await this.markFailed(batch, item, this.reasonFor(e));
      return 'failed';
    }
  }

  /**
   * Rewrites a batch's counters from its rows, in the caller's transaction.
   *
   * ## Why counting beats incrementing
   *
   * These counters used to be a tally kept alongside the rows: `paid_count + 1`
   * here, `failed_count + 1` there, `skipped_count + n` on cancel. A tally is an
   * independent claim about the rows, and an independent claim can drift from
   * them. It did: a 1,000-row batch finished with `paid_count = 792` while only
   * 764 rows were `paid`, and once `paid + failed + skipped` reached
   * `item_count` the next increment tripped `payout_counts_within_total`, the
   * chunk threw, and the batch sat in `processing` forever. Twenty-eight rows
   * had two terminal events each.
   *
   * Making the transition atomic (`WHERE status = 'pending'`) removed almost all
   * of it — twenty-eight duplicates became one — but "almost" is the wrong
   * property for bookkeeping that a check constraint is willing to halt a
   * payroll run over.
   *
   * So the counters stop being a tally and become a **cache of a fact**. Derived
   * inside the same transaction as the row that changed, they cannot disagree
   * with the rows no matter what sequence of retries, races or double-calls
   * produced them — the arithmetic that was going wrong simply no longer exists.
   * `payout_counts_within_total` then holds by construction rather than by
   * everybody remembering to increment exactly once.
   *
   * The cost is three indexed counts per item instead of one addition.
   * `payout_items(batch_id)` is indexed, and a thousand-row batch measured no
   * slower than the version that was corrupting itself.
   */
  private async recount(
    // Structural rather than drizzle's transaction type: this is called with a
    // `tx` from inside `db.transaction()` and with `this.db` from the retry
    // path, and `execute` is the only capability it needs from either.
    tx: { execute: (query: SQL) => Promise<unknown> },
    batchId: string,
  ): Promise<void> {
    await tx.execute(sql`
      UPDATE payments.payout_batches b
         SET paid_count    = c.paid,
             failed_count  = c.failed,
             skipped_count = c.skipped,
             paid_minor    = c.paid_minor,
             updated_at    = now()
        FROM (
          SELECT
            count(*) FILTER (WHERE status = 'paid')                        AS paid,
            count(*) FILTER (WHERE status = 'failed')                      AS failed,
            count(*) FILTER (WHERE status = 'skipped')                     AS skipped,
            COALESCE(sum(amount_minor) FILTER (WHERE status = 'paid'), 0)  AS paid_minor
          FROM payments.payout_items
          WHERE batch_id = ${batchId}
        ) c
       WHERE b.id = ${batchId}
    `);
  }

  /** A sentence the uploader can act on, from whatever the send path threw. */
  private reasonFor(e: unknown): string {
    if (e instanceof DomainError) {
      // The domain message is already written for a person — "There was not
      // enough in your wallet", not "INSUFFICIENT_FUNDS".
      return e.message;
    }
    const message = (e as Error)?.message ?? 'Unknown error';
    // Anything else is ours, and the uploader can do nothing about it. Say so
    // rather than leaking a stack-shaped string into a reconciliation report.
    return `Could not be paid (${message.slice(0, 120)})`;
  }

  /**
   * Marks one item paid. Returns false if somebody else already finished it.
   *
   * ## The `status = 'pending'` in the WHERE clause is the whole fix
   *
   * This method used to update the item unconditionally and then add 1 to
   * `paid_count` unconditionally. Run it twice for the same item — which is
   * possible, see below — and the batch reports one more paid item than it
   * contains. Postgres catches that with `payout_counts_within_total`
   * (`paid + failed + skipped <= item_count`), the chunk throws, and the batch
   * stalls in `processing` forever. That is exactly how the 1,000-row batch
   * P04 asks for failed.
   *
   * Why the same item can be processed twice: `runChunk` claims work with a
   * plain `SELECT ... WHERE status = 'pending' LIMIT n`, which takes no locks
   * and marks nothing. `PayoutsJobs` guards its own ticks with a re-entrancy
   * flag and an advisory lock, but `runDue()` is a public method — an admin
   * "run now", a test driving the service directly, or a second process that
   * does not take the lock all re-read the same pending rows.
   *
   * The jobs comment says this is safe because every payment is keyed
   * `payout:<batchId>:<rowNumber>`. That is true and it is *why no money moves
   * twice* — but derived keys make the **ledger** idempotent, not this
   * service's counters. The bookkeeping had no such protection.
   *
   * So the transition itself becomes the claim: `UPDATE ... WHERE id = ? AND
   * status = 'pending'` succeeds for exactly one caller, and everything
   * downstream — the item event, the counter, the outbox message — happens only
   * for the caller that won. A loser does nothing at all, which is the correct
   * amount of work to do about an item somebody else already finished.
   */
  private async markPaid(
    batch: BatchRow,
    item: ItemRow,
    refs: { entryId: string | null; paymentId?: string; transferId?: string },
  ): Promise<boolean> {
    const usdMinor = await this.money
      .usdValueMinor(item.asset, BigInt(item.amountMinor))
      .catch(() => 0n);
    const scale = await this.money.assetScale(item.asset).catch(() => 2);

    const won = await this.db.transaction(async (tx) => {
      const claimed = await tx
        .update(payoutItems)
        .set({
          status: 'paid',
          entryId: refs.entryId,
          paymentId: refs.paymentId ?? null,
          transferId: refs.transferId ?? null,
          usdMinor: usdMinor.toString(),
          error: null,
          attempts: item.attempts + 1,
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(payoutItems.id, item.id), eq(payoutItems.status, 'pending')))
        .returning({ id: payoutItems.id });

      if (!claimed.length) return false;

      await tx.insert(payoutItemEvents).values({
        itemId: item.id,
        fromStatus: item.status,
        toStatus: 'paid',
        reason: null,
      });

      await this.recount(tx, batch.id);

      await tx
        .insert(outbox)
        .values(this.itemEvent(batch, item, 'paid', null, refs.entryId, scale));

      return true;
    });

    if (!won) return false;

    /*
     * `payout batch throughput` — M04 §Observability, added in P4.8's audit.
     *
     * Counted per *item*, not per batch: throughput is items per second, and a
     * batch counter would report one event for a nine-thousand-row payroll run
     * and nothing at all while it was running.
     *
     * Incremented after the transaction commits rather than inside it, because
     * a counter that moved and then rolled back would over-report forever —
     * Prometheus counters have no way to take one back.
     */
    this.metrics.payoutItems.inc({ outcome: 'paid' });
    return true;
  }

  /** Marks one item failed. Returns false if somebody else already finished it. */
  private async markFailed(batch: BatchRow, item: ItemRow, reason: string): Promise<boolean> {
    const scale = await this.money.assetScale(item.asset).catch(() => 2);

    const won = await this.db.transaction(async (tx) => {
      // Same claim-by-transition as `markPaid`, and for the same reason: a
      // second caller must not add a second 1 to `failed_count`.
      const claimed = await tx
        .update(payoutItems)
        .set({
          status: 'failed',
          // §3d: "a failure with an entry id would be claiming money moved."
          entryId: null,
          error: reason,
          attempts: item.attempts + 1,
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(payoutItems.id, item.id), eq(payoutItems.status, 'pending')))
        .returning({ id: payoutItems.id });

      if (!claimed.length) return false;

      await tx.insert(payoutItemEvents).values({
        itemId: item.id,
        fromStatus: item.status,
        toStatus: 'failed',
        reason,
      });

      await this.recount(tx, batch.id);

      await tx.insert(outbox).values(this.itemEvent(batch, item, 'failed', reason, null, scale));

      return true;
    });

    if (!won) return false;

    // Both outcomes, because the ratio is the signal. Successes alone cannot
    // tell a quiet hour from a rail that is refusing everything.
    this.metrics.payoutItems.inc({ outcome: 'failed' });
    return true;
  }

  /**
   * `payout.item.completed`.
   *
   * `scale` is a required argument, and that is the point. The first version
   * sent `item.amountMinor` — **minor** units — while the contract declares
   * `decimalString` and every other event on this bus carries major units.
   *
   * The schema could not catch it: `decimalString` is
   * `/^\d+(\.\d+)?$/`, and `"1000"` satisfies that perfectly well while meaning
   * a thousand dollars where ten moved. `validateEvent` passed, the conformance
   * suite passed, and a consumer would have been out by a factor of a hundred.
   *
   * Passing the scale in rather than reaching for the money client keeps this
   * synchronous — it is called inside the transaction that writes the item —
   * and makes the conversion impossible to forget at a call site.
   */
  private itemEvent(
    batch: BatchRow,
    item: ItemRow,
    status: 'paid' | 'failed' | 'skipped',
    error: string | null,
    entryId: string | null,
    scale: number,
  ) {
    return {
      topic: Topics.payout.itemCompleted,
      payload: buildEvent({
        type: Topics.payout.itemCompleted,
        aggregateId: item.id,
        traceId: batch.traceId ?? batch.id,
        actor: batch.userId,
        payload: {
          batchId: batch.id,
          itemId: item.id,
          userId: batch.userId,
          rowNumber: item.rowNumber,
          status,
          asset: item.asset,
          amount: toMajor(BigInt(item.amountMinor), scale),
          error,
          entryId,
        },
      }),
    };
  }

  /** Closes a batch once nothing is pending. */
  private async finish(batchId: string): Promise<void> {
    const [b] = (await this.db
      .select()
      .from(payoutBatches)
      .where(eq(payoutBatches.id, batchId))
      .limit(1)) as BatchRow[];
    if (!b || b.status === 'completed' || b.status === 'cancelled') return;

    const scale = await this.money.assetScale(b.asset).catch(() => 2);

    await this.db.transaction(async (tx) => {
      // `completed` even when every item failed, and `failureReason` says so.
      // "Failed" would suggest the batch never ran, which is a different thing
      // from a batch that ran and could not pay anybody.
      await tx
        .update(payoutBatches)
        .set({
          status: 'completed',
          failureReason:
            b.paidCount === 0 && b.failedCount > 0 ? 'No item could be paid.' : b.failureReason,
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(payoutBatches.id, batchId));

      await tx.insert(outbox).values({
        topic: Topics.payout.batchCompleted,
        payload: buildEvent({
          type: Topics.payout.batchCompleted,
          aggregateId: b.id,
          traceId: b.traceId ?? b.id,
          actor: b.userId,
          payload: {
            batchId: b.id,
            userId: b.userId,
            asset: b.asset,
            itemCount: b.itemCount,
            paidCount: b.paidCount,
            failedCount: b.failedCount,
            skippedCount: b.skippedCount,
            paidAmount: toMajor(BigInt(b.paidMinor), scale),
            requestedAmount: toMajor(BigInt(b.totalMinor), scale),
          },
        }),
      });
    });
  }

  /**
   * Re-queues the failed items of a finished batch (screen 47: "retry failed").
   *
   * The idempotency key is unchanged — it is derived from the row — so a retry
   * of an item that *did* post despite appearing to fail replays the original
   * payment instead of making a second one. That is the property that makes a
   * retry button safe to offer at all.
   */
  async retryFailed(userId: string, id: string): Promise<BatchView> {
    const batch = await this.byId(id);
    if (!batch || batch.userId !== userId) throw new NotFoundException('Batch not found');
    if (batch.status === 'processing' || batch.status === 'queued') {
      throw new DomainError(ErrorCode.CONFLICT, 'That batch is still running.', [
        { issue: 'still_running' },
      ]);
    }

    /*
     * The key gets an attempt suffix, and this is the subtle part.
     *
     * `sendResolved` treats a `failed` payment as terminal: replaying its
     * idempotency key returns the failure rather than trying again. So a retry
     * that reused `payout:<batchId>:<rowNumber>` could never succeed — it would
     * replay "insufficient funds" forever, and a retry button that cannot
     * change anything is worse than no button.
     *
     * Re-keying is safe *here specifically* because of what a failed item is:
     * `payout_failed_has_no_entry` guarantees `entry_id IS NULL`, and §3d
     * guarantees a failed item posted nothing at all. There is no entry under
     * the old key, so a new key cannot produce a second payment for money that
     * already moved — which is the property re-keying would otherwise destroy.
     *
     * The base key is still derived from the uploaded row, so re-*uploading*
     * the same file remains impossible to double-pay. Only an explicit retry of
     * a recorded failure advances the suffix.
     */
    const failedItems = (await this.db
      .select()
      .from(payoutItems)
      .where(and(eq(payoutItems.batchId, id), eq(payoutItems.status, 'failed')))) as ItemRow[];

    const reset: Array<{ id: string }> = [];
    for (const item of failedItems) {
      await this.db
        .update(payoutItems)
        .set({
          status: 'pending',
          error: null,
          idempotencyKey: `payout:${id}:${item.rowNumber}:r${item.attempts}`,
          updatedAt: new Date(),
        })
        .where(eq(payoutItems.id, item.id));
      reset.push({ id: item.id });
    }

    if (!reset.length) {
      throw new DomainError(ErrorCode.CONFLICT, 'Nothing in that batch failed.', [
        { issue: 'nothing_to_retry' },
      ]);
    }

    // Derived, not decremented: the rows just went back to `pending`, so a
    // recount is the whole truth. Subtracting `reset.length` said the same
    // thing only as long as nothing else had ever miscounted.
    await this.recount(this.db, id);

    await this.db
      .update(payoutBatches)
      .set({
        status: 'queued',
        failureReason: null,
        completedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(payoutBatches.id, id));

    return this.view((await this.byId(id))!);
  }

  // --- Reconciliation --------------------------------------------------------

  /**
   * The reconciliation report (screen 47, M04 §Outputs).
   *
   * Built from the items' own entry ids, which is what makes it worth having:
   * every `paid` row names a ledger entry, so the report can be checked against
   * the ledger rather than against another copy of itself.
   *
   * Written through `writeCsv`, which neutralises formula injection — the
   * recipient names in this file came from an upload, and the person opening it
   * in Excel is trusting us.
   */
  async reconciliation(
    userId: string,
    id: string,
  ): Promise<{ filename: string; csv: string; summary: Record<string, string> }> {
    const batch = await this.byId(id);
    if (!batch || batch.userId !== userId) throw new NotFoundException('Batch not found');

    const scale = await this.money.assetScale(batch.asset).catch(() => 2);
    const rows = (await this.db
      .select()
      .from(payoutItems)
      .where(eq(payoutItems.batchId, id))
      .orderBy(asc(payoutItems.rowNumber))) as ItemRow[];

    const csv = writeCsv(
      ['row', 'recipient', 'name', 'destination', 'amount', 'asset', 'status', 'entry_id', 'error'],
      rows.map((r) => [
        String(r.rowNumber),
        r.recipientRef,
        r.recipientName ?? '',
        r.destination,
        toMajor(BigInt(r.amountMinor), scale),
        r.asset,
        r.status,
        r.entryId ?? '',
        r.error ?? '',
      ]),
    );

    const paidMinor = rows
      .filter((r) => r.status === 'paid')
      .reduce((sum, r) => sum + BigInt(r.amountMinor), 0n);

    return {
      filename: `${safeFilename(batch.filename, 'payout')}-reconciliation.csv`,
      csv,
      summary: {
        batchId: batch.id,
        asset: batch.asset,
        items: String(rows.length),
        paid: String(rows.filter((r) => r.status === 'paid').length),
        failed: String(rows.filter((r) => r.status === 'failed').length),
        skipped: String(rows.filter((r) => r.status === 'skipped').length),
        // Computed from the rows, not read from the batch counters. If the two
        // ever disagree, this is the one that is checkable against the ledger —
        // and a report that quoted the denormalised total would hide the bug.
        paidTotal: toMajor(paidMinor, scale),
        requestedTotal: toMajor(BigInt(batch.totalMinor), scale),
      },
    };
  }

  // --- Reads -----------------------------------------------------------------

  async get(userId: string, id: string): Promise<BatchView> {
    const batch = await this.byId(id);
    if (!batch || batch.userId !== userId) throw new NotFoundException('Batch not found');
    return this.view(batch);
  }

  /** `capped + 1` so `meta.hasMore` is measured — see `TopupsService.history`. */
  async list(userId: string, limit = 20): Promise<Page<BatchView>> {
    const capped = Math.min(Math.max(limit, 1), 100);
    const rows = (await this.db
      .select()
      .from(payoutBatches)
      .where(eq(payoutBatches.userId, userId))
      .orderBy(desc(payoutBatches.createdAt))
      .limit(capped + 1)) as BatchRow[];
    return limitedList(await Promise.all(rows.map((b) => this.view(b))), capped);
  }

  async items(userId: string, id: string, limit = 100, offset = 0) {
    const batch = await this.byId(id);
    if (!batch || batch.userId !== userId) throw new NotFoundException('Batch not found');
    const scale = await this.money.assetScale(batch.asset).catch(() => 2);

    /*
     * `capped + 1`, and it matters more here than anywhere else in this file.
     *
     * A batch can hold ten thousand items and screen 47 pages through them. A
     * `hasMore: false` on row 100 of 9,000 would tell the uploader their payroll
     * had a hundred rows — and the fifty that failed are exactly the ones they
     * are looking for.
     */
    const capped = Math.min(Math.max(limit, 1), 1_000);
    const rows = (await this.db
      .select()
      .from(payoutItems)
      .where(eq(payoutItems.batchId, id))
      .orderBy(asc(payoutItems.rowNumber))
      .limit(capped + 1)
      .offset(Math.max(offset, 0))) as ItemRow[];

    return limitedList(
      rows.map((r) => ({
      id: r.id,
      rowNumber: r.rowNumber,
      destination: r.destination,
      recipient: r.recipientRef,
      recipientName: r.recipientName,
      amount: toMajor(BigInt(r.amountMinor), scale),
      status: r.status,
      error: r.error,
        entryId: r.entryId,
        attempts: r.attempts,
      })),
      capped,
    );
  }

  // --- Internals -------------------------------------------------------------

  private fileError(e: unknown): Error {
    if (e instanceof PayoutFileError) {
      return new DomainError(ErrorCode.VALIDATION_ERROR, e.message, [{ field: 'csv', issue: 'unusable_file' }]);
    }
    return e as Error;
  }

  private async byId(id: string): Promise<BatchRow | undefined> {
    const [row] = await this.db.select().from(payoutBatches).where(eq(payoutBatches.id, id)).limit(1);
    return row as BatchRow | undefined;
  }

  private async findByKey(userId: string, key: string): Promise<BatchRow | undefined> {
    const [row] = await this.db
      .select()
      .from(payoutBatches)
      .where(and(eq(payoutBatches.userId, userId), eq(payoutBatches.idempotencyKey, key)))
      .limit(1);
    return row as BatchRow | undefined;
  }

  private async view(b: BatchRow): Promise<BatchView> {
    const scale = await this.money.assetScale(b.asset).catch(() => 2);
    return {
      id: b.id,
      status: b.status,
      asset: b.asset,
      filename: b.filename,
      source: b.source,
      itemCount: b.itemCount,
      paidCount: b.paidCount,
      failedCount: b.failedCount,
      skippedCount: b.skippedCount,
      total: toMajor(BigInt(b.totalMinor), scale),
      paid: toMajor(BigInt(b.paidMinor), scale),
      rejected: (b.rejected ?? []) as RejectedRow[],
      requiresApproval: b.requiresApproval,
      approvedBy: b.approvedBy,
      failureReason: b.failureReason,
      createdAt: b.createdAt.toISOString(),
      completedAt: b.completedAt ? b.completedAt.toISOString() : null,
    };
  }
}

export interface BatchRow {
  id: string;
  userId: string;
  source: 'csv' | 'api';
  filename: string | null;
  asset: string;
  status: BatchStatus;
  itemCount: number;
  paidCount: number;
  failedCount: number;
  skippedCount: number;
  totalMinor: string;
  paidMinor: string;
  usdMinor: string;
  rejected: unknown;
  requiresApproval: boolean;
  approvedBy: string | null;
  approvedAt: Date | null;
  failureReason: string | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}

export interface ItemRow {
  id: string;
  batchId: string;
  rowNumber: number;
  destination: 'wallet' | 'bank';
  recipientRef: string;
  recipientName: string | null;
  recipientUserId: string | null;
  asset: string;
  amountMinor: string;
  usdMinor: string;
  reference: string | null;
  status: 'pending' | 'paid' | 'failed' | 'skipped';
  entryId: string | null;
  paymentId: string | null;
  transferId: string | null;
  error: string | null;
  attempts: number;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}
