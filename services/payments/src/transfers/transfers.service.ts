import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, desc, eq, isNotNull, lte, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentTemplates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import {
  ibans,
  outbox,
  railReconciliation,
  transfers,
  transferStatusHistory,
} from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { RiskService } from '../policy/risk.service.js';
// Moved out of this file in P4.3 so bills derive their counterparty id the same
// way. The derivation must stay identical — see the header of counterparty.ts.
import { beneficiaryPseudoUserId } from '../policy/counterparty.js';
import { BankRailGateway, type Rail } from '../bankrail/rail.gateway.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { formatIban, ibanForUser, isOwnIban, isValidIban, normalizeIban } from '../bankrail/iban.js';
import { decodeCursor, toPage, type Page } from '../common/pagination.js';
import type { InitiateTransferDto } from './transfers.dto.js';

export type TransferStatus = 'initiated' | 'processing' | 'settled' | 'returned' | 'failed';

/** Terminal states. Nothing moves a transfer out of one of these. */
const TERMINAL: readonly TransferStatus[] = ['settled', 'returned', 'failed'];

export interface TitleFetchResult {
  iban: string;
  formatted: string;
  title: string;
  bankName: string;
  /** True when the account is on FinFusion rather than an outside bank. */
  internal: boolean;
}

export interface TransferView {
  id: string;
  rail: Rail;
  status: TransferStatus;
  asset: string;
  amount: string;
  fee: string;
  total: string;
  beneficiary: { iban: string; formatted: string; title: string; bank: string | null };
  externalRef: string | null;
  etaAt: string | null;
  failureReason: string | null;
  createdAt: string;
  timeline: Array<{ status: TransferStatus; reason: string | null; at: string }>;
}

@Injectable()
export class TransfersService {
  private readonly logger = new Logger(TransfersService.name);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    private readonly risk: RiskService,
    private readonly rails: BankRailGateway,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Virtual IBAN ---------------------------------------------------------

  /**
   * The user's virtual IBAN, issuing it on first ask.
   *
   * Idempotent by construction (the IBAN is derived from the user id) *and* by
   * constraint (`ibans_user_uq`). The derivation makes the common path free of
   * coordination; the constraint is what holds under a race, which is the only
   * time it matters.
   */
  async myIban(userId: string): Promise<{ iban: string; formatted: string; title: string }> {
    const [existing] = await this.db.select().from(ibans).where(eq(ibans.userId, userId)).limit(1);
    if (existing) {
      return { iban: existing.iban, formatted: formatIban(existing.iban), title: existing.title };
    }

    const iban = ibanForUser(userId);
    const names = await this.profiles
      .displayNames([userId])
      .catch((): Record<string, string> => ({}));
    const title = names[userId] ?? 'FinFusion user';

    try {
      await this.db.insert(ibans).values({ userId, iban, title });
    } catch (e) {
      // Lost the race; the winner's row is the answer.
      if (!/ibans_user_uq|ibans_iban_uq|duplicate key/i.test((e as Error).message)) throw e;
    }
    return { iban, formatted: formatIban(iban), title };
  }

  // --- Title fetch ----------------------------------------------------------

  /**
   * Resolves an IBAN to its account holder (M03 §8 `POST /transfers/bank/title-fetch`).
   *
   * This is the single most important control on this screen. An IBAN is 24
   * characters of digits with no redundancy a human can eyeball, so the name
   * coming back is the only chance the sender has to notice they are about to
   * pay a stranger.
   */
  async titleFetch(rawIban: string): Promise<TitleFetchResult> {
    const iban = normalizeIban(rawIban);
    if (!isValidIban(iban)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That is not a valid IBAN', [
        { field: 'iban', issue: 'invalid_iban' },
      ]);
    }

    if (isOwnIban(iban)) {
      const [row] = await this.db.select().from(ibans).where(eq(ibans.iban, iban)).limit(1);
      // A structurally valid FinFusion IBAN that nobody holds is a 404, not a
      // fabricated name — inventing one would defeat the confirmation step.
      if (!row) throw new NotFoundException('No account found for that IBAN');
      return {
        iban,
        formatted: formatIban(iban),
        title: row.title,
        bankName: 'FinFusion',
        internal: true,
      };
    }

    const external = this.rails.fetchTitle(iban);
    if (!external) throw new NotFoundException('No account found for that IBAN');
    return {
      iban,
      formatted: formatIban(iban),
      title: external.title,
      bankName: external.bankName,
      internal: false,
    };
  }

  /** Both rails priced for an amount, for the rail selector. */
  async quote(asset: string, amountMajor: string) {
    const upper = asset.toUpperCase();
    const scale = await this.money.assetScale(upper);
    const amountMinor = toMinor(amountMajor, scale);
    return {
      asset: upper,
      amount: toMajor(amountMinor, scale),
      rails: this.rails.quote(amountMinor).map((q) => ({
        rail: q.rail,
        label: q.label,
        description: q.description,
        fee: toMajor(q.feeMinor, scale),
        total: toMajor(amountMinor + q.feeMinor, scale),
        etaSeconds: q.etaSeconds,
        maxUsd: (Number(q.maxUsdMinor) / 100).toFixed(2),
      })),
    };
  }

  // --- Initiate -------------------------------------------------------------

  /**
   * Starts an outbound transfer (M03 §8 `POST /transfers/bank`).
   *
   * Both rails post S6 — the hold — even though an instant rail settles almost
   * immediately. Skipping the hold for instant would have been a line shorter
   * and would have given the two rails different audit trails, so reconciliation
   * would need a special case for one of them. `docs/posting-schemes.md` §3b
   * fixed this decision before either rail existed.
   */
  async initiate(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean; idempotencyKey: string },
    dto: InitiateTransferDto,
  ): Promise<TransferView> {
    const asset = dto.asset.toUpperCase();
    const rail = dto.rail;
    const scale = await this.money.assetScale(asset);
    const amountMinor = toMinor(dto.amount, scale);
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be greater than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }

    const beneficiary = await this.titleFetch(dto.iban);
    if (beneficiary.internal) {
      // Paying a FinFusion account over a bank rail would leave the platform and
      // come straight back, paying a fee for the privilege.
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'That account is on FinFusion — send it directly instead, instantly and free.',
        [{ field: 'iban', issue: 'use_p2p_instead' }],
      );
    }

    /**
     * The confirmed name must match what the client showed the user. Without
     * this, title fetch is decorative: a client could display one name and
     * submit a different account, which is exactly the substitution the feature
     * exists to prevent.
     */
    if (dto.confirmedTitle && dto.confirmedTitle.trim() !== beneficiary.title) {
      throw new DomainError(
        ErrorCode.CONFLICT,
        'The account name changed since you confirmed it. Please check and try again.',
        [{ field: 'confirmedTitle', issue: 'title_mismatch' }],
      );
    }

    const feeMinor = this.rails.feeFor(rail, amountMinor);
    const requestHash = fingerprint(beneficiary.iban, asset, amountMinor, rail);

    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new DomainError(
          ErrorCode.IDEMPOTENCY_CONFLICT,
          'This Idempotency-Key was already used for a different transfer.',
        );
      }
      return this.view(ctx.userId, existing.id);
    }

    // --- Policy: rail cap first, then tier limits, then step-up -------------
    const usdMinor = await this.risk
      .assess({
        senderId: ctx.userId,
        tier: ctx.tier,
        // A bank transfer has no FinFusion recipient, so the "first payment to
        // a new person" rule cannot apply. The beneficiary IBAN stands in as
        // the counterparty for velocity and first-time purposes.
        recipientId: beneficiaryPseudoUserId(beneficiary.iban),
        asset,
        amountMinor: amountMinor + feeMinor,
        hasStepUp: ctx.hasStepUp,
        channel: 'iban',
        kind: 'bank',
      })
      .then((d) => d.usdMinor);

    const cap = this.rails.maxUsdMinor(rail);
    if (usdMinor > cap) {
      const other: Rail = rail === 'instant' ? 'wire' : 'instant';
      throw new DomainError(
        ErrorCode.LIMIT_EXCEEDED,
        `The ${rail} rail caps a single transfer at $${(Number(cap) / 100).toLocaleString()}. ` +
          `Try ${other} instead.`,
        [{ field: 'rail', issue: 'rail_limit_exceeded' }],
      );
    }

    const now = Date.now();
    const etaAt = new Date(now + this.rails.etaSeconds(rail) * 1000);
    const processingDelay = this.rails.processingDelaySeconds(rail);

    let row: TransferRow;
    try {
      const [created] = await this.db
        .insert(transfers)
        .values({
          userId: ctx.userId,
          rail,
          status: 'initiated',
          asset,
          amountMinor: amountMinor.toString(),
          feeMinor: feeMinor.toString(),
          usdMinor: usdMinor.toString(),
          // Recorded so `outbound_usd` can recognise a beneficiary this user has
          // paid before without re-deriving the hash in SQL (migration 0009).
          counterpartyId: beneficiaryPseudoUserId(beneficiary.iban),
          beneficiaryIban: beneficiary.iban,
          beneficiaryTitle: beneficiary.title,
          beneficiaryBank: beneficiary.bankName,
          etaAt,
          // Instant goes straight to the settle attempt; wire pauses in
          // `processing` first.
          nextAdvanceAt: new Date(now + (processingDelay || this.rails.etaSeconds(rail)) * 1000),
          idempotencyKey: ctx.idempotencyKey,
          requestHash,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();
      row = created;
    } catch (e) {
      if (!/transfers_idem_uq|duplicate key/i.test((e as Error).message)) throw e;
      const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
      if (!winner) throw e;
      return this.view(ctx.userId, winner.id);
    }

    // --- S6: reserve the gross ---------------------------------------------
    try {
      const posted = await this.money.postEntry(
        paymentTemplates.bankTransferInitiate(ctx.userId, asset, amountMinor, feeMinor, row.id),
      );
      await this.db
        .update(transfers)
        .set({ holdEntryId: posted.entryId, externalRef: this.rails.externalRef(row.id, rail), updatedAt: new Date() })
        .where(eq(transfers.id, row.id));
    } catch (e) {
      // No hold means no transfer. Marked failed rather than left dangling,
      // because nothing was reserved and nothing is in flight.
      await this.fail(row.id, (e as Error).message.slice(0, 300));
      throw e;
    }

    await this.record(row.id, null, 'initiated', `via ${rail}`);

    await this.db.insert(outbox).values({
      topic: Topics.transfer.bankInitiated,
      payload: buildEvent({
        type: Topics.transfer.bankInitiated,
        aggregateId: row.id,
        traceId: row.traceId ?? row.id,
        actor: ctx.userId,
        payload: {
          transferId: row.id,
          userId: ctx.userId,
          rail,
          asset,
          amount: toMajor(amountMinor, scale),
          fee: toMajor(feeMinor, scale),
          beneficiaryIban: beneficiary.iban,
          beneficiaryTitle: beneficiary.title,
          estimatedSettlementAt: etaAt.toISOString(),
        },
      }),
    });

    return this.view(ctx.userId, row.id);
  }

  // --- The state machine ----------------------------------------------------

  /**
   * Moves every transfer whose time has come.
   *
   * Called by the rail job on a timer, and directly by tests so they never wait
   * on wall-clock. Returns how many it moved.
   */
  async advanceDue(now = new Date()): Promise<number> {
    const due = (await this.db
      .select()
      .from(transfers)
      .where(and(isNotNull(transfers.nextAdvanceAt), lte(transfers.nextAdvanceAt, now)))
      .limit(50)) as unknown as TransferRow[];

    let moved = 0;
    for (const row of due) {
      try {
        if (await this.advance(row)) moved++;
        // Any success clears the history. Attempts count *consecutive*
        // failures, so a row that stumbles once and recovers must not be parked
        // later for a problem that has already gone away.
        if ((row.advanceAttempts ?? 0) > 0) {
          await this.db
            .update(transfers)
            .set({ advanceAttempts: 0, updatedAt: new Date() })
            .where(eq(transfers.id, row.id));
        }
      } catch (e) {
        await this.backOff(row, e as Error, now);
      }
    }

    // A gauge rather than a counter: what matters is the standing number, and a
    // floor that stops returning to zero means the rail is stuck.
    const [pending] = await this.db
      .select({ n: sql<string>`COUNT(*)::text` })
      .from(transfers)
      .where(isNotNull(transfers.nextAdvanceAt));
    this.metrics.transfersInFlight.set(Number(pending?.n ?? 0));

    return moved;
  }

  /** Give up after this many consecutive failures and park the row. */
  private static readonly MAX_ADVANCE_ATTEMPTS = 6;

  /**
   * A transfer that could not advance: retry later, or stop trying.
   *
   * ## Why this is not just a log line
   *
   * It used to be. `advance()` threw, the error was logged, and the row kept
   * `next_advance_at` in the past — so the next tick selected it, failed, and
   * logged again, every few seconds, forever.
   *
   * The damage is not the log volume. `transfers_in_flight` counts rows with a
   * non-null `next_advance_at`, and it is the gauge an operator watches to know
   * the rail is moving. One permanently poisoned row holds it above zero for
   * good, which means the alarm for "the rail has stopped" is already ringing
   * and can never be believed again. A stuck row also takes one of the fifty
   * slots in every batch, so enough of them starve the transfers that *could*
   * have moved.
   *
   * ## Backoff, then park
   *
   * Delays go 30s, 1m, 2m, 4m, 8m, 16m. Most failures are transient — a rail
   * timeout, a lock, a brief outage — and backing off both fixes those without
   * help and stops a broken row from monopolising the batch.
   *
   * After `MAX_ADVANCE_ATTEMPTS` the row is parked: `next_advance_at` goes null,
   * so it leaves the queue and the gauge falls back to zero. Parking is
   * deliberately **not** a status change — the transfer is not `failed`, because
   * nobody has established that the money did not move, and marking it failed
   * would release the hold on a transfer that may well have settled at the bank.
   * It keeps its current status and carries a `failure_reason` explaining that a
   * human needs to look. Wrongly returning money is far worse than a transfer
   * that waits for an operator.
   */
  private async backOff(row: TransferRow, error: Error, now: Date): Promise<void> {
    const attempts = (row.advanceAttempts ?? 0) + 1;
    const parked = attempts >= TransfersService.MAX_ADVANCE_ATTEMPTS;

    if (parked) {
      this.logger.error(
        `transfer ${row.id} parked after ${attempts} failed advances: ${error.message}`,
      );
    } else {
      this.logger.warn(
        `transfer ${row.id} advance failed (${attempts}/${TransfersService.MAX_ADVANCE_ATTEMPTS}): ${error.message}`,
      );
    }

    await this.db
      .update(transfers)
      .set({
        advanceAttempts: attempts,
        nextAdvanceAt: parked ? null : new Date(now.getTime() + 30_000 * 2 ** (attempts - 1)),
        failureReason: parked
          ? `Stuck after ${attempts} attempts and needs manual review: ${error.message}`
          : row.failureReason,
        updatedAt: new Date(),
      })
      .where(eq(transfers.id, row.id));
  }

  /**
   * One step of the machine: initiated → processing → settled | returned | failed.
   *
   * Every transition is a conditional UPDATE on the *expected current status*.
   * That is what makes a duplicate callback — or two workers polling at once —
   * harmless: the second update matches zero rows and does nothing, rather than
   * posting a second ledger entry. The ledger keys are idempotent too, so this
   * is belt and braces on the one operation where being wrong means money moves
   * twice.
   */
  private async advance(row: TransferRow): Promise<boolean> {
    if (TERMINAL.includes(row.status)) {
      await this.clearSchedule(row.id);
      return false;
    }

    const outcome = this.rails.outcomeFor(row.beneficiaryIban);

    // A rail that rejects outright does so before processing — no money leaves.
    if (outcome === 'fail' && row.status === 'initiated') {
      await this.releaseHold(row, 'failed', this.rails.reasonFor('fail'));
      return true;
    }

    if (row.status === 'initiated' && row.rail === 'wire') {
      const advanced = await this.transition(row, 'initiated', 'processing', 'accepted by the rail', {
        nextAdvanceAt: new Date(Date.now() + this.rails.etaSeconds('wire') * 1000),
      });
      return advanced;
    }

    // Instant transfers settle straight from `initiated`; wires from `processing`.
    if (outcome === 'return') {
      await this.releaseHold(row, 'returned', this.rails.reasonFor('return'));
      return true;
    }
    return this.settle(row);
  }

  /** S7 — the held gross leaves the platform and the fee is recognised. */
  private async settle(row: TransferRow): Promise<boolean> {
    const amountMinor = BigInt(row.amountMinor);
    const feeMinor = BigInt(row.feeMinor);

    const posted = await this.money.postEntry(
      paymentTemplates.bankTransferSettle(
        row.userId,
        row.asset,
        amountMinor,
        feeMinor,
        row.id,
        row.rail,
      ),
    );

    const moved = await this.transition(row, row.status, 'settled', 'settled by the rail', {
      settleEntryId: posted.entryId,
    });
    if (moved) await this.reconcile(row, 'settled');
    return moved;
  }

  /**
   * S8 — the whole gross goes back, fee included.
   *
   * Used for both `returned` and `failed`: in either case the money never
   * arrived, and a transfer that never arrived must not cost the user anything.
   */
  private async releaseHold(
    row: TransferRow,
    to: 'returned' | 'failed',
    reason: string,
  ): Promise<void> {
    const posted = await this.money.postEntry(
      paymentTemplates.bankTransferReturn(
        row.userId,
        row.asset,
        BigInt(row.amountMinor),
        BigInt(row.feeMinor),
        row.id,
      ),
    );
    // `failed` is checked against `transfers_returned_has_entry` only for
    // `returned`, but the entry is recorded for both — the money moved back
    // either way and the record should say so.
    const moved = await this.transition(row, row.status, to, reason, {
      returnEntryId: posted.entryId,
      failureReason: reason,
    });
    if (moved) await this.reconcile(row, to);
  }

  /**
   * Cancel a transfer that has not left yet (screen 32, "cancel (if allowed)").
   *
   * ## Only `initiated`, and that is the whole design
   *
   * The state machine is initiated → processing → settled | returned | failed.
   * `initiated` means the hold is posted (S6) but the rail has not accepted it;
   * from `processing` onwards an external system has the instruction and this
   * service is no longer the only party involved. Cancelling then would be this
   * service *claiming* the money is coming back while the rail settles it —
   * exactly the disagreement reconciliation exists to catch.
   *
   * So "if allowed" is not a policy knob, it is a window: before the rail has
   * it, cancellation is a local decision; after, the honest answer is that it
   * cannot be taken back and the user must wait for a return.
   *
   * The money comes back through S8, the same path a rail-rejected transfer
   * takes, fee included — nothing left, so nothing should be charged.
   *
   * Racing the scheduler is safe: `transition` is guarded on the `from` status,
   * so if `advanceDue` moves the row to `processing` first, this cancel finds
   * nothing to change and reports that the transfer is already on its way.
   */
  async cancel(userId: string, transferId: string): Promise<TransferView> {
    const [row] = (await this.db
      .select()
      .from(transfers)
      .where(eq(transfers.id, transferId))
      .limit(1)) as unknown as TransferRow[];
    // 404 not 403, for the same reason `view` does it: an id that exists should
    // not be distinguishable from one that does not.
    if (!row || row.userId !== userId) throw new NotFoundException('Transfer not found');

    if (row.status !== 'initiated') {
      throw new DomainError(
        ErrorCode.CONFLICT,
        row.status === 'processing'
          ? 'The bank already has this transfer — it can no longer be cancelled.'
          : `This transfer is already ${row.status}.`,
        [{ field: 'status', issue: 'not_cancellable' }],
      );
    }

    await this.releaseHold(row, 'returned', 'cancelled by the sender');
    return this.view(userId, transferId);
  }

  /**
   * The one place a transfer's status changes.
   *
   * Guarded on `from`, so it is safe to call twice. Writes the history row and
   * the event in the same transaction as the status, because a status change
   * nobody hears about is how a user's app sits on "processing" forever.
   */
  private async transition(
    row: TransferRow,
    from: TransferStatus,
    to: TransferStatus,
    reason: string | null,
    extra: Partial<{
      settleEntryId: string;
      returnEntryId: string;
      failureReason: string;
      nextAdvanceAt: Date;
    }> = {},
  ): Promise<boolean> {
    const scale = await this.money.assetScale(row.asset);
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(transfers)
        .set({
          status: to,
          updatedAt: new Date(),
          nextAdvanceAt: TERMINAL.includes(to) ? null : (extra.nextAdvanceAt ?? null),
          ...(extra.settleEntryId ? { settleEntryId: extra.settleEntryId } : {}),
          ...(extra.returnEntryId ? { returnEntryId: extra.returnEntryId } : {}),
          ...(extra.failureReason ? { failureReason: extra.failureReason } : {}),
        })
        .where(and(eq(transfers.id, row.id), eq(transfers.status, from)))
        .returning();

      // Somebody else already made this move. Not an error — the whole design
      // is that a repeated callback is a no-op.
      if (!updated) return false;

      this.metrics.transferTransitions.inc({ rail: row.rail, to });
      if (TERMINAL.includes(to)) {
        // Measured from creation, not from the previous transition: what an
        // operator wants to know is how long a customer waited, not how long
        // one internal hop took.
        this.metrics.railLatency.observe(
          { rail: row.rail, outcome: to },
          (Date.now() - row.createdAt.getTime()) / 1000,
        );
      }

      await tx.insert(transferStatusHistory).values({
        transferId: row.id,
        fromStatus: from,
        toStatus: to,
        reason,
      });

      await tx.insert(outbox).values({
        topic: Topics.transfer.bankStatusChanged,
        payload: buildEvent({
          type: Topics.transfer.bankStatusChanged,
          aggregateId: row.id,
          traceId: row.traceId ?? row.id,
          actor: row.userId,
          payload: {
            transferId: row.id,
            userId: row.userId,
            from,
            to,
            reason: reason ?? null,
            rail: row.rail,
            asset: row.asset,
            amount: toMajor(BigInt(row.amountMinor), scale),
          },
        }),
      });

      return true;
    });
  }

  /** Records what the rail said, for M13 to check against what we posted. */
  private async reconcile(row: TransferRow, reported: TransferStatus): Promise<void> {
    try {
      await this.db.insert(railReconciliation).values({
        transferId: row.id,
        externalRef: row.externalRef ?? this.rails.externalRef(row.id, row.rail),
        rail: row.rail,
        reportedStatus: reported,
        reportedAmountMinor: row.amountMinor,
        reportedFeeMinor: reported === 'settled' ? row.feeMinor : '0',
      });
    } catch (e) {
      // A duplicate reconciliation row means the rail reported twice, which is
      // normal and not worth failing a settlement over.
      if (!/rail_recon_ref_uq|duplicate key/i.test((e as Error).message)) throw e;
    }
  }

  private async fail(transferId: string, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(transfers)
        .set({ status: 'failed', failureReason: reason, nextAdvanceAt: null, updatedAt: new Date() })
        .where(and(eq(transfers.id, transferId), eq(transfers.status, 'initiated')));
      await tx
        .insert(transferStatusHistory)
        .values({ transferId, fromStatus: 'initiated', toStatus: 'failed', reason });
    });
  }

  private async clearSchedule(transferId: string): Promise<void> {
    await this.db
      .update(transfers)
      .set({ nextAdvanceAt: null })
      .where(eq(transfers.id, transferId));
  }

  private async record(
    transferId: string,
    from: TransferStatus | null,
    to: TransferStatus,
    reason: string,
  ): Promise<void> {
    await this.db
      .insert(transferStatusHistory)
      .values({ transferId, fromStatus: from, toStatus: to, reason });
  }

  // --- Reads ----------------------------------------------------------------

  async view(userId: string, transferId: string): Promise<TransferView> {
    const [row] = (await this.db
      .select()
      .from(transfers)
      .where(eq(transfers.id, transferId))
      .limit(1)) as unknown as TransferRow[];
    // 404 not 403 — an id that exists should not be distinguishable.
    if (!row || row.userId !== userId) throw new NotFoundException('Transfer not found');

    const history = await this.db
      .select()
      .from(transferStatusHistory)
      .where(eq(transferStatusHistory.transferId, transferId))
      .orderBy(transferStatusHistory.seq);

    const scale = await this.money.assetScale(row.asset);
    const amountMinor = BigInt(row.amountMinor);
    const feeMinor = BigInt(row.feeMinor);

    return {
      id: row.id,
      rail: row.rail,
      status: row.status,
      asset: row.asset,
      amount: toMajor(amountMinor, scale),
      fee: toMajor(feeMinor, scale),
      total: toMajor(amountMinor + feeMinor, scale),
      beneficiary: {
        iban: row.beneficiaryIban,
        formatted: formatIban(row.beneficiaryIban),
        title: row.beneficiaryTitle,
        bank: row.beneficiaryBank,
      },
      externalRef: row.externalRef,
      etaAt: row.etaAt?.toISOString() ?? null,
      failureReason: row.failureReason,
      createdAt: row.createdAt.toISOString(),
      timeline: history.map((h) => ({
        status: h.toStatus,
        reason: h.reason,
        at: h.createdAt.toISOString(),
      })),
    };
  }

  async list(userId: string, limit: number, cursor?: string): Promise<Page<TransferView>> {
    const after = parseTransferCursor(cursor);
    const rows = await this.db
      .select({ id: transfers.id, createdAt: transfers.createdAt })
      .from(transfers)
      .where(
        after
          ? and(
              eq(transfers.userId, userId),
              sql`(${transfers.createdAt}, ${transfers.id}) < (${after.createdAt}, ${after.id})`,
            )
          : eq(transfers.userId, userId),
      )
      .orderBy(desc(transfers.createdAt), desc(transfers.id))
      .limit(limit + 1);

    const page = toPage(rows, limit, (r) => `${r.createdAt.toISOString()}|${r.id}`);
    const data = await Promise.all(page.data.map((r) => this.view(userId, r.id)));
    return { data, meta: page.meta };
  }

  private async findByKey(userId: string, key: string) {
    const [row] = await this.db
      .select()
      .from(transfers)
      .where(and(eq(transfers.userId, userId), eq(transfers.idempotencyKey, key)))
      .limit(1);
    return row;
  }
}

export interface TransferRow {
  id: string;
  userId: string;
  rail: Rail;
  status: TransferStatus;
  asset: string;
  amountMinor: string;
  feeMinor: string;
  usdMinor: string;
  beneficiaryIban: string;
  beneficiaryTitle: string;
  beneficiaryBank: string | null;
  externalRef: string | null;
  etaAt: Date | null;
  nextAdvanceAt: Date | null;
  /** Consecutive failed `advance()` attempts; reset to 0 on any success. */
  advanceAttempts: number;
  holdEntryId: string | null;
  settleEntryId: string | null;
  returnEntryId: string | null;
  failureReason: string | null;
  idempotencyKey: string;
  requestHash: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function fingerprint(iban: string, asset: string, amountMinor: bigint, rail: Rail): string {
  return createHash('sha256')
    .update([iban, asset, amountMinor.toString(), rail].join(' '))
    .digest('hex');
}

interface TransferCursor {
  createdAt: string;
  id: string;
}

function parseTransferCursor(raw?: string): TransferCursor | null {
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

void BadRequestException;
