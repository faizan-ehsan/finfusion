import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { coa, merchantTemplates } from '@finfusion/ledger-kit';
import { DB, type MerchantDb } from '../db/db.module.js';
import { ACTIVE_DISPUTE_STATES, disputes, merchants, payments, refunds, type KeyMode } from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { PaymentsClient } from '../clients/payments.client.js';
import { CardClient } from '../clients/card.client.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { enqueueEvent } from '../events/outbox.js';
import { refundSplit } from './pricing.js';
import { sandboxAvailable } from '../settlement/sandbox-balance.js';
import { isUuid, keysetOrder, keysetPage, keysetWhere, major, parseAmount, recordMerchantEvent, where, type AcquiringActor } from './common.js';
import { refundView, type PaymentRow, type RefundRow } from './views.js';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * Refunds (P06 `POST /refunds`; M06 "refunds (full/partial)"), posted as S25.
 *
 * ## The split is decided under a lock, before any money moves
 *
 * The payment row is locked, what is left of it is read, the draw (fee back,
 * reserve, pending, settled — ADR-014 §2) is computed and *reserved* on the
 * row, and only then does S25 post. Two refunds of the same payment at once
 * therefore cannot both draw the same remainder, and cannot together refund
 * more than was paid: the second waits for the first's lock and sees what the
 * first left.
 *
 * ## The ledger decides whether the merchant can pay for it
 *
 * The part drawn from `SETTLED` is the merchant's own available money, and the
 * ledger's I4 guard refuses to take it below zero. That refusal is the answer
 * "you are X short", not an outage: the reservation is released and the
 * merchant is told how much (ADR-014 §4 — the platform does not lend for a
 * refund).
 *
 * ## A card refund has a second leg
 *
 * S25 credits the card network's position; the card service then returns the
 * money to the cardholder. If that is refused for good, S25r undoes S25 and the
 * refund fails with the buckets restored. If it is merely unreachable, the job
 * asks again with the same key.
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly paymentsApi: PaymentsClient,
    private readonly card: CardClient,
    private readonly metrics: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async create(
    merchant: MerchantRow,
    mode: KeyMode,
    input: { paymentId?: unknown; amount?: unknown; reason?: unknown },
    actor: AcquiringActor,
  ) {
    if (!isUuid(input.paymentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    // A live refund from the portal moves the business's money to someone
    // else: confirmed like any other outgoing movement. A server key has no
    // person to step up — its permission (`refunds:write`) is the control.
    if (mode === 'live' && actor.kind === 'user' && !actor.stepUp) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you before refunding a live payment.');
    }
    if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'reason must be text', [{ field: 'reason', issue: 'malformed' }]);
    }
    const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
    if (reason !== null && reason.length > 200) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'reason must be at most 200 characters', [{ field: 'reason', issue: 'too_long' }]);
    }

    const [peek] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.id, input.paymentId), eq(payments.merchantId, merchant.id), eq(payments.mode, mode)))
      .limit(1);
    if (!peek) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment not found');
    const scale = await this.money.assetScale(peek.asset);
    const requested = input.amount === undefined || input.amount === null ? null : parseAmount(input.amount, scale);

    const { refund, payment } = await this.db.transaction(async (tx) => {
      const [p] = await tx.select().from(payments).where(eq(payments.id, peek.id)).for('update');
      if (p.status !== 'succeeded') {
        throw new DomainError(ErrorCode.CONFLICT, 'Only a successful payment can be refunded.', [{ issue: 'payment_not_succeeded' }]);
      }
      // A dispute holds the payment's money until it is decided (P6.8): a refund
      // now would return what the freeze is holding, and the customer could be
      // repaid twice — once here and once if the business lost.
      const [disputed] = await tx
        .select({ id: disputes.id })
        .from(disputes)
        .where(and(eq(disputes.paymentId, p.id), inArray(disputes.state, [...ACTIVE_DISPUTE_STATES])))
        .limit(1);
      if (disputed) {
        throw new DomainError(ErrorCode.CONFLICT, 'This payment is being disputed. Resolve the dispute instead of refunding it.', [
          { issue: 'payment_disputed' },
        ]);
      }
      // What lost disputes returned is gone from the payment too.
      const refundable = BigInt(p.amountMinor) - BigInt(p.refundedMinor) - BigInt(p.disputedMinor);
      if (refundable <= 0n) {
        throw new DomainError(ErrorCode.CONFLICT, 'This payment has already been refunded in full.', [{ issue: 'fully_refunded' }]);
      }
      const amountMinor = requested ?? refundable;
      if (amountMinor <= 0n || amountMinor > refundable) {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          `At most ${major(refundable, scale)} ${p.asset} of this payment can still be refunded.`,
          [{ field: 'amount', issue: 'exceeds_refundable' }],
        );
      }
      const split = refundSplit(buckets(p), amountMinor);
      // Test mode has no ledger to refuse it, so the sandbox's own books do —
      // a refund the live balance could not cover must not pass in the sandbox
      // either, or the sandbox teaches an integration something live will not do.
      if (p.mode === 'test' && split.fromSettledMinor > 0n) {
        const available = await sandboxAvailable(tx, p.merchantId, p.asset);
        if (split.fromSettledMinor > available) {
          const short = split.fromSettledMinor - (available > 0n ? available : 0n);
          throw new DomainError(
            ErrorCode.INSUFFICIENT_FUNDS,
            `Your available balance is ${major(short, scale)} ${p.asset} short of this refund. It will cover it once more payments settle.`,
            [{ issue: 'insufficient_balance' }],
          );
        }
      }
      const [r] = await tx
        .insert(refunds)
        .values({
          merchantId: p.merchantId,
          mode: p.mode,
          paymentId: p.id,
          amountMinor: amountMinor.toString(),
          feeBackMinor: split.feeBackMinor.toString(),
          fromReserveMinor: split.fromReserveMinor.toString(),
          fromPendingMinor: split.fromPendingMinor.toString(),
          fromSettledMinor: split.fromSettledMinor.toString(),
          reason,
          requestedByKind: actor.kind,
          requestedById: actor.id,
        })
        .returning();
      const [updated] = await tx
        .update(payments)
        .set({
          feeRemainingMinor: sql`${payments.feeRemainingMinor} - ${split.feeBackMinor.toString()}::numeric`,
          reserveRemainingMinor: sql`${payments.reserveRemainingMinor} - ${split.fromReserveMinor.toString()}::numeric`,
          pendingRemainingMinor: sql`${payments.pendingRemainingMinor} - ${split.fromPendingMinor.toString()}::numeric`,
          refundedMinor: sql`${payments.refundedMinor} + ${amountMinor.toString()}::numeric`,
          updatedAt: new Date(),
        })
        .where(eq(payments.id, p.id))
        .returning();
      return { refund: r, payment: updated };
    });

    if (mode === 'test') return refundView(await this.succeed(refund, payment, merchant), scale, payment.asset);
    return refundView(await this.run(refund, payment, merchant), scale, payment.asset);
  }

  /** S25, then the card leg, then the customer's feed — each step resumable. */
  private async run(r: RefundRow, p: PaymentRow, merchant: MerchantRow): Promise<RefundRow> {
    if (!r.entryId) {
      try {
        const posted = await this.money.postEntry(
          merchantTemplates.refund({
            refundId: r.id,
            paymentId: p.id,
            merchantId: p.merchantId,
            asset: p.asset,
            amountMinor: BigInt(r.amountMinor),
            feeBackMinor: BigInt(r.feeBackMinor),
            split: splitOf(r),
            to: p.method === 'wallet' ? { kind: 'wallet', userId: p.userId! } : { kind: 'card' },
          }),
        );
        r = await this.patch(r.id, { entryId: posted.entryId });
      } catch (e) {
        if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
          const available = await this.money
            .balance(coa.merchant(p.merchantId, p.asset, 'SETTLED').code)
            .catch(() => 0n);
          const short = BigInt(r.fromSettledMinor) - available;
          const scale = await this.money.assetScale(p.asset);
          const message =
            short > 0n
              ? `Your available balance is ${major(short, scale)} ${p.asset} short of this refund. It will cover it once more payments settle.`
              : 'Your available balance cannot cover this refund right now.';
          await this.failAndRestore(r, 'insufficient_balance', message);
          throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, message, [{ issue: 'insufficient_balance' }]);
        }
        if (e instanceof DomainError) {
          this.logger.error(`ledger refused S25 for refund ${r.id}: ${e.message}`);
          await this.failAndRestore(r, 'ledger_rejected', 'This refund could not be completed.');
          throw new DomainError(ErrorCode.INTERNAL, 'This refund could not be completed.', [{ issue: 'ledger_rejected' }]);
        }
        return this.defer(r, `S25: ${(e as Error).message}`);
      }
    }

    if (p.method === 'card' && !r.cardRefundId) {
      const scale = await this.money.assetScale(p.asset);
      try {
        const out = await this.card.refund(merchant.id, `refund:${r.id}`, {
          captureId: p.cardCaptureId!,
          amount: major(r.amountMinor, scale)!,
          ...(r.reason ? { reason: r.reason } : {}),
        });
        r = await this.patch(r.id, { cardRefundId: out.refundId });
      } catch (e) {
        if (e instanceof DomainError) {
          // Refused for good — the capture cannot take this refund any more.
          // S25 must not stand without its second leg: undo it exactly.
          this.logger.warn(`card network refused refund ${r.id}: ${e.message}; reversing S25`);
          try {
            await this.money.postEntry(
              merchantTemplates.refundReversal({
                refundId: r.id,
                paymentId: p.id,
                merchantId: p.merchantId,
                asset: p.asset,
                amountMinor: BigInt(r.amountMinor),
                feeBackMinor: BigInt(r.feeBackMinor),
                split: splitOf(r),
              }),
            );
          } catch (reverseError) {
            // The reversal itself did not land: keep the refund in flight so
            // the job retries the card leg (and, failing that, the reversal).
            return this.defer(r, `S25r: ${(reverseError as Error).message}`);
          }
          await this.failAndRestore(r, 'card_refund_refused', `The card network refused the refund: ${e.message}`, { keepEntry: true });
          throw new DomainError(ErrorCode.CONFLICT, `The card network refused the refund: ${e.message}`, [{ issue: 'card_refund_refused' }]);
        }
        return this.defer(r, `card refund: ${(e as Error).message}`);
      }
    }
    return this.succeed(r, p, merchant);
  }

  private async succeed(r: RefundRow, p: PaymentRow, merchant: MerchantRow): Promise<RefundRow> {
    const scale = await this.money.assetScale(p.asset);
    const liveWallet = r.mode === 'live' && p.method === 'wallet';
    const done = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(refunds)
        .set({
          status: 'succeeded',
          succeededAt: new Date(),
          customerSide: liveWallet ? 'pending' : 'none',
          nextAttemptAt: liveWallet ? new Date() : null,
          updatedAt: new Date(),
        })
        .where(and(eq(refunds.id, r.id), eq(refunds.status, 'processing')))
        .returning();
      if (!row) return null;
      const view = refundView(row, scale, p.asset);
      await recordMerchantEvent(tx, { merchantId: row.merchantId, mode: row.mode, type: 'refund.succeeded', objectId: row.id, data: view });
      if (row.mode === 'live') {
        const [after] = await tx.select({ refunded: payments.refundedMinor, amount: payments.amountMinor }).from(payments).where(eq(payments.id, p.id));
        await enqueueEvent(tx, Topics.merchant.paymentRefunded, row.id, {
          refundId: row.id,
          paymentId: p.id,
          merchantId: p.merchantId,
          merchantName: merchant.displayName,
          ownerUserId: merchant.ownerUserId,
          customerUserId: p.userId!,
          method: p.method,
          asset: p.asset,
          amount: view.amount,
          feeReturned: view.feeReturned,
          full: BigInt(after.refunded) === BigInt(after.amount),
          reason: row.reason,
          entryId: row.entryId!,
        });
      }
      return row;
    });
    if (!done) return (await this.db.select().from(refunds).where(eq(refunds.id, r.id)))[0];
    this.metrics.refunds.inc({ asset: p.asset });
    if (liveWallet) await this.tellCustomerSide(done, p);
    return (await this.db.select().from(refunds).where(eq(refunds.id, r.id)))[0];
  }

  /** The refund did not happen: mark it, and give the payment its remainders back. */
  private async failAndRestore(r: RefundRow, code: string, message: string, opts: { keepEntry?: boolean } = {}): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(refunds)
        .set({
          status: 'failed',
          failureCode: code,
          failureMessage: message.slice(0, 300),
          // S25 stood and was reversed: the refund keeps its entry id for the
          // audit trail only when S25r undid it; otherwise nothing posted.
          entryId: opts.keepEntry ? r.entryId : null,
          nextAttemptAt: null,
          updatedAt: new Date(),
        })
        .where(and(eq(refunds.id, r.id), eq(refunds.status, 'processing')))
        .returning();
      if (!row) return;
      await tx
        .update(payments)
        .set({
          feeRemainingMinor: sql`${payments.feeRemainingMinor} + ${row.feeBackMinor}::numeric`,
          reserveRemainingMinor: sql`${payments.reserveRemainingMinor} + ${row.fromReserveMinor}::numeric`,
          pendingRemainingMinor: sql`${payments.pendingRemainingMinor} + ${row.fromPendingMinor}::numeric`,
          refundedMinor: sql`${payments.refundedMinor} - ${row.amountMinor}::numeric`,
          updatedAt: new Date(),
        })
        .where(eq(payments.id, row.paymentId));
      await recordMerchantEvent(tx, {
        merchantId: row.merchantId,
        mode: row.mode,
        type: 'refund.failed',
        objectId: row.id,
        data: { id: row.id, paymentId: row.paymentId, failure: { code, message } },
      });
    });
  }

  private async defer(r: RefundRow, reason: string): Promise<RefundRow> {
    const attempts = r.attempts + 1;
    const wait = Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 10), RETRY_MAX_MS);
    this.logger.warn(`refund ${r.id} deferred (attempt ${attempts}): ${reason}`);
    return this.patch(r.id, { attempts, nextAttemptAt: new Date(Date.now() + wait) });
  }

  private async tellCustomerSide(r: RefundRow, p: PaymentRow): Promise<void> {
    try {
      await this.paymentsApi.refund(p.id, { refundId: r.id, amountMinor: BigInt(r.amountMinor), entryId: r.entryId! });
      await this.patch(r.id, { customerSide: 'done', nextAttemptAt: null });
    } catch (e) {
      this.logger.warn(`could not tell payments about refund ${r.id}: ${(e as Error).message}`);
      await this.patch(r.id, { attempts: r.attempts + 1, nextAttemptAt: new Date(Date.now() + RETRY_BASE_MS) });
    }
  }

  /** The job: refunds whose ledger entry, card leg or feed line is still owed. */
  async reconcile(now = new Date()): Promise<{ resumed: number }> {
    const due = await this.db
      .select({ refund: refunds, payment: payments, merchant: merchants })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .innerJoin(merchants, eq(merchants.id, refunds.merchantId))
      .where(
        and(
          isNotNull(refunds.nextAttemptAt),
          lte(refunds.nextAttemptAt, now),
          or(eq(refunds.status, 'processing'), eq(refunds.customerSide, 'pending')),
        ),
      )
      .limit(50);
    let resumed = 0;
    for (const { refund: r, payment: p, merchant: m } of due) {
      try {
        if (r.status === 'processing') await this.run(r, p, m);
        else if (r.customerSide === 'pending') await this.tellCustomerSide(r, p);
        resumed++;
      } catch (e) {
        // A refusal found by the job is recorded on the refund by `run`; the
        // job has no caller to tell.
        this.logger.warn(`reconcile refund ${r.id}: ${(e as Error).message}`);
      }
    }
    return { resumed };
  }

  async get(merchantId: string, mode: KeyMode, id: string) {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Refund not found');
    const [r] = await this.db
      .select()
      .from(refunds)
      .where(and(eq(refunds.id, id), eq(refunds.merchantId, merchantId), eq(refunds.mode, mode)))
      .limit(1);
    if (!r) throw new DomainError(ErrorCode.NOT_FOUND, 'Refund not found');
    const [p] = await this.db.select({ asset: payments.asset }).from(payments).where(eq(payments.id, r.paymentId));
    return refundView(r, await this.money.assetScale(p.asset), p.asset);
  }

  async forPayment(paymentId: string, asset: string) {
    const rows = await this.db.select().from(refunds).where(eq(refunds.paymentId, paymentId)).orderBy(asc(refunds.createdAt));
    const scale = await this.money.assetScale(asset);
    return rows.map((r) => refundView(r, scale, asset));
  }

  async list(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string; status?: string }) {
    const limit = parseLimit(q.limit);
    const status = q.status && ['processing', 'succeeded', 'failed'].includes(q.status) ? (q.status as RefundRow['status']) : undefined;
    const rows = await this.db
      .select({ refund: refunds, asset: payments.asset })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(
        where(
          eq(refunds.merchantId, merchantId),
          eq(refunds.mode, mode),
          status ? eq(refunds.status, status) : undefined,
          keysetWhere(refunds.createdAt, refunds.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(refunds.createdAt, refunds.id))
      .limit(limit + 1);
    const page = keysetPage(rows.map((r) => ({ ...r, id: r.refund.id, createdAt: r.refund.createdAt })), limit);
    const scales = new Map<string, number>();
    for (const a of new Set(page.data.map((r) => r.asset))) scales.set(a, await this.money.assetScale(a));
    return { data: page.data.map((r) => refundView(r.refund, scales.get(r.asset)!, r.asset)), meta: page.meta };
  }

  /** Refunds still in flight on a payment — the portal shows them as pending. */
  async inFlight(paymentId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<string>`count(*)::text` })
      .from(refunds)
      .where(and(eq(refunds.paymentId, paymentId), inArray(refunds.status, ['processing'])));
    return Number(row?.n ?? 0);
  }

  private async patch(id: string, set: Partial<typeof refunds.$inferInsert>): Promise<RefundRow> {
    const [row] = await this.db
      .update(refunds)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(refunds.id, id))
      .returning();
    return row;
  }
}

function buckets(p: PaymentRow) {
  return {
    amountMinor: BigInt(p.amountMinor),
    feeMinor: BigInt(p.feeMinor),
    reserveMinor: BigInt(p.reserveMinor),
    feeRemainingMinor: BigInt(p.feeRemainingMinor),
    reserveRemainingMinor: BigInt(p.reserveRemainingMinor),
    pendingRemainingMinor: BigInt(p.pendingRemainingMinor),
    // Lost disputes returned this much already (P6.8); it is no longer the payment's to refund.
    refundedMinor: BigInt(p.refundedMinor) + BigInt(p.disputedMinor),
  };
}

function splitOf(r: RefundRow) {
  return {
    reserveMinor: BigInt(r.fromReserveMinor),
    pendingMinor: BigInt(r.fromPendingMinor),
    settledMinor: BigInt(r.fromSettledMinor),
  };
}
