import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { templates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, payments, paymentStatusHistory } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient, type ResolvedRecipient } from '../clients/profile.client.js';
import { RiskService } from '../policy/risk.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { feeFromBps } from '../policy/fee.policy.js';
import { loadPaymentsEnv } from '../config/env.js';
import type { SendP2pDto } from './p2p.dto.js';

export interface SendContext {
  userId: string;
  tier: string | undefined;
  hasStepUp: boolean;
  idempotencyKey: string;
}

export interface PaymentView {
  id: string;
  status: string;
  asset: string;
  amount: string;
  fee: string;
  note: string | null;
  entryId: string | null;
  recipient: { userId: string; displayName: string; tag: string | null };
  createdAt: string;
  /** True when this response replayed an earlier request rather than moving money. */
  replayed: boolean;
}

/** Ledger idempotency key for a P2P send. Derived from the payment id, so a */
/** retry of the same payment can never post a second entry.                 */
const ledgerIdem = (paymentId: string): string => `p2p:${paymentId}`;

/**
 * The refunding user's idempotency key for refunding `paymentId`.
 *
 * Derived, never client-supplied: combined with `UNIQUE (from_user_id,
 * idempotency_key)` this makes a second refund of the same payment impossible
 * rather than merely rejected.
 */
const refundIdem = (paymentId: string): string => `refund:${paymentId}`;

@Injectable()
export class P2pService {
  private readonly logger = new Logger(P2pService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Title fetch: who is behind this handle, before the sender commits. */
  async resolve(handle: string): Promise<ResolvedRecipient> {
    return this.profiles.resolve(handle);
  }

  /**
   * Sends money from one FinFusion user to another.
   *
   * The ordering here is the whole design:
   *
   *   resolve -> price -> risk -> persist intent -> post to ledger -> settle
   *
   * The intent row is written *before* the ledger call and only marked settled
   * after it returns. That ordering is what makes a crash survivable: a
   * `pending` row with no `entryId` is a question we can answer later by asking
   * the ledger about a deterministic idempotency key, whereas posting first
   * would leave money moved with no local record of why.
   */
  async send(ctx: SendContext, dto: SendP2pDto): Promise<PaymentView> {
    const asset = dto.asset.toUpperCase();
    const recipient = await this.profiles.resolve(dto.to);
    const scale = await this.money.assetScale(asset);

    let amountMinor: bigint;
    try {
      amountMinor = toMinor(dto.amount, scale);
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [
        { field: 'amount', issue: 'invalid_for_asset_scale' },
      ]);
    }

    return this.sendResolved(ctx, recipient, {
      asset,
      amountMinor,
      note: dto.note,
      // Trust the client's stated channel when it gives one — only it can tell a
      // scanned QR from a typed tag — and otherwise record what the handle
      // actually turned out to be.
      channel: dto.channel ?? recipient.matchedOn,
      kind: 'p2p',
    });
  }

  /**
   * The send path, from an already-resolved recipient onward.
   *
   * Split out so settling a money request goes through *exactly* this code —
   * same idempotency, same risk gate, same crash recovery — rather than a
   * parallel implementation that would drift. The caller supplies minor units
   * because it has already had to know the asset's scale to do its own
   * arithmetic; converting twice invites the two conversions to disagree.
   */
  async sendResolved(
    ctx: SendContext,
    recipient: ResolvedRecipient,
    params: {
      asset: string;
      amountMinor: bigint;
      note?: string | undefined;
      channel: 'tag' | 'email' | 'phone' | 'qr' | 'link' | 'contact';
      kind: 'p2p' | 'request' | 'link' | 'scheduled' | 'payout';
      /**
       * This send returns a payment to whoever made it.
       *
       * Not folded into `kind`, because `kind` is written to the `payment_kind`
       * DB enum and a refund is stored as an ordinary `p2p` — it is a payment
       * like any other once it has happened. This flag exists only to tell the
       * risk gate what it is.
       */
      isRefund?: boolean;
    },
  ): Promise<PaymentView> {
    const { asset, amountMinor } = params;

    if (recipient.userId === ctx.userId) {
      throw new BadRequestException('You cannot send money to yourself');
    }
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Amount must be greater than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }

    const scale = await this.money.assetScale(asset);
    const requestHash = fingerprint(recipient.userId, asset, amountMinor, params.note);

    // --- Idempotency: has this key been used by this sender before? ---------
    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new DomainError(
          ErrorCode.IDEMPOTENCY_CONFLICT,
          'This Idempotency-Key was already used for a different payment.',
        );
      }
      if (existing.status === 'settled' || existing.status === 'failed') {
        return this.view(existing, recipient, scale, true);
      }
      // Left `pending` by an interrupted attempt — finish it rather than
      // starting a second one.
      return this.settleThrough(existing, recipient, scale, true);
    }

    // --- Policy -------------------------------------------------------------
    const decision = await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: recipient.userId,
      asset,
      amountMinor,
      hasStepUp: ctx.hasStepUp,
      // Fraud signals (M03 §6). Channel matters because "scanned a QR code in a
      // shop" and "typed an @tag from a message" carry very different risk for
      // an identical amount, and by the time a payment reaches the ledger they
      // look like the same string.
      channel: params.channel,
      kind: params.kind,
      ...(params.isRefund ? { isRefund: true } : {}),
    });

    const feeMinor = feeFromBps(amountMinor, this.env.P2P_FEE_BPS);

    // --- Persist the intent -------------------------------------------------
    let row: PaymentRow;
    try {
      const [created] = await this.db
        .insert(payments)
        .values({
          kind: params.kind,
          fromUserId: ctx.userId,
          toUserId: recipient.userId,
          asset,
          amountMinor: amountMinor.toString(),
          feeMinor: feeMinor.toString(),
          usdMinor: decision.usdMinor.toString(),
          status: 'pending',
          channel: params.channel,
          note: params.note ?? null,
          idempotencyKey: ctx.idempotencyKey,
          requestHash,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();
      row = created;
    } catch (e) {
      // Concurrent duplicate: the unique index caught a request that raced this
      // one. Re-read and resume the winner instead of posting twice.
      if (!/payments_idem_uq|duplicate key/i.test((e as Error).message)) throw e;
      const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
      if (!winner) throw e;
      return winner.status === 'pending'
        ? this.settleThrough(winner, recipient, scale, true)
        : this.view(winner, recipient, scale, true);
    }

    await this.record(row.id, null, 'pending', 'created');
    // Timed here rather than around the whole method: the part worth measuring
    // against M03 §1's 200ms budget is the settlement, not the idempotency
    // lookup that a replay short-circuits.
    return this.metrics.timeSend(params.kind, asset, () =>
      this.settleThrough(row, recipient, scale, false),
    );
  }

  /**
   * Posts the ledger entry for a pending payment and marks it settled.
   *
   * Safe to call more than once for the same payment: the ledger key is derived
   * from the payment id, so a second call returns the original entry instead of
   * moving money again.
   */
  private async settleThrough(
    row: PaymentRow,
    recipient: ResolvedRecipient,
    scale: number,
    replayed: boolean,
  ): Promise<PaymentView> {
    const amountMinor = BigInt(row.amountMinor);
    const feeMinor = BigInt(row.feeMinor);

    let entryId: string;
    try {
      const posted = await this.money.postEntry(
        templates.p2pTransfer(
          row.fromUserId,
          row.toUserId,
          row.asset,
          amountMinor,
          feeMinor,
          ledgerIdem(row.id),
        ),
      );
      entryId = posted.entryId;
    } catch (e) {
      if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
        await this.fail(row.id, e.message);
        throw e;
      }
      // Anything else (ledger down, bad gateway) leaves the row `pending` on
      // purpose: the money may or may not have moved, and guessing "failed"
      // would be a lie the user would act on. The retry path resolves it.
      this.logger.error(`payment ${row.id} left pending: ${(e as Error).message}`);
      throw e;
    }

    const settled = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(payments)
        .set({ status: 'settled', entryId, updatedAt: new Date() })
        .where(and(eq(payments.id, row.id), eq(payments.status, 'pending')))
        .returning();

      // Someone else settled it between our post and this update — their row is
      // the truth, and the ledger entry is the same one either way.
      if (!updated) {
        const [current] = await tx.select().from(payments).where(eq(payments.id, row.id)).limit(1);
        return current;
      }

      await tx.insert(paymentStatusHistory).values({
        paymentId: row.id,
        fromStatus: 'pending',
        toStatus: 'settled',
        reason: `ledger entry ${entryId}`,
      });

      // Same transaction as the state change — an event that escapes without
      // its payment (or vice versa) is the failure mode the outbox exists for.
      await tx.insert(outbox).values({
        topic: Topics.pay.p2pSent,
        payload: buildEvent({
          type: Topics.pay.p2pSent,
          aggregateId: row.id,
          traceId: row.traceId ?? TraceContext.get()?.traceId ?? row.id,
          actor: row.fromUserId,
          payload: {
            paymentId: row.id,
            fromUserId: row.fromUserId,
            toUserId: row.toUserId,
            asset: row.asset,
            // Per the event contract (P3.1), `amount` is what the recipient
            // actually receives — gross minus fee. Consumers building a
            // "you received X" message must not have to know the fee model.
            amount: toMajor(amountMinor - feeMinor, scale),
            fee: toMajor(feeMinor, scale),
            channel: row.channel,
            entryId,
            note: row.note ?? undefined,
          },
        }),
      });

      return updated;
    });

    return this.view(settled, recipient, scale, replayed);
  }

  private async fail(paymentId: string, reason: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(payments)
        .set({ status: 'failed', failureReason: reason, updatedAt: new Date() })
        .where(and(eq(payments.id, paymentId), eq(payments.status, 'pending')));
      await tx.insert(paymentStatusHistory).values({
        paymentId,
        fromStatus: 'pending',
        toStatus: 'failed',
        reason,
      });
    });
  }

  private async record(
    paymentId: string,
    from: 'pending' | 'settled' | 'failed' | 'reversed' | null,
    to: 'pending' | 'settled' | 'failed' | 'reversed',
    reason: string,
  ): Promise<void> {
    await this.db
      .insert(paymentStatusHistory)
      .values({ paymentId, fromStatus: from, toStatus: to, reason });
  }

  private async findByKey(userId: string, key: string): Promise<PaymentRow | undefined> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(and(eq(payments.fromUserId, userId), eq(payments.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  /**
   * Refund a payment you received (screen 15, M03 §2 "repeat/refund").
   *
   * ## A refund is a payment, not an undo
   *
   * It runs the ordinary send path in the opposite direction rather than
   * reversing the original entry. Three reasons, in order of how much they
   * matter:
   *
   * 1. **The money has to actually be there.** The recipient may have spent it.
   *    Reversing an entry would create a balance out of nothing; sending one is
   *    checked against the wallet like any other payment.
   * 2. **The audit trail stays append-only.** Two payments that both happened is
   *    the truth. One entry mutated after the fact is a story about the past.
   * 3. It reuses S2 exactly — same risk gate, same idempotency, same crash
   *    recovery — instead of a parallel path that would drift.
   *
   * ## Why it cannot happen twice
   *
   * The idempotency key is derived from the original payment id, and
   * `UNIQUE (from_user_id, idempotency_key)` already exists. So a second refund
   * of the same payment is not "checked for" — it is impossible, and a
   * double-tap replays the first refund instead of making another. That is a
   * constraint doing the work rather than a read-then-write that a concurrent
   * request could slip between.
   */
  async refund(userId: string, paymentId: string): Promise<PaymentView> {
    const original = await this.get(userId, paymentId);

    // Only the person who was paid can give it back.
    if (original.toUserId !== userId) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Only the recipient can refund a payment', [
        { field: 'paymentId', issue: 'not_the_recipient' },
      ]);
    }
    if (original.status !== 'settled') {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Only a settled payment can be refunded — this one is ${original.status}`,
        [{ field: 'paymentId', issue: 'not_settled' }],
      );
    }

    const sender = await this.profiles
      .displayNames([original.fromUserId])
      .catch((): Record<string, string> => ({}));
    const tags = await this.profiles.tags([original.fromUserId]);

    // The refund returns the amount, not the total. The fee the original sender
    // paid was the cost of sending, and it was not received — refunding it would
    // take money from the recipient that never reached them.
    return this.sendResolved(
      {
        userId,
        tier: undefined,
        // A refund goes back where the money came from, so it cannot be used to
        // move funds to a stranger. Step-up would be friction with no threat
        // behind it.
        hasStepUp: true,
        idempotencyKey: refundIdem(paymentId),
      },
      {
        userId: original.fromUserId,
        displayName: sender[original.fromUserId] ?? 'a FinFusion user',
        tag: tags[original.fromUserId] ?? null,
        avatarKey: null,
        matchedOn: 'tag',
      },
      {
        asset: original.asset,
        amountMinor: BigInt(original.amountMinor),
        note: `Refund of ${paymentId.split('-')[0].toUpperCase()}`,
        channel: 'contact',
        kind: 'p2p',
        isRefund: true,
      },
    );
  }

  /** The refund of a payment, if one has been made. */
  async refundOf(userId: string, paymentId: string): Promise<PaymentRow | undefined> {
    return this.findByKey(userId, refundIdem(paymentId));
  }

  /** Fetch one payment the caller is party to. */
  async get(userId: string, paymentId: string): Promise<PaymentRow> {
    const [row] = await this.db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    // A 404 rather than a 403 for a payment belonging to someone else: telling a
    // stranger that an id exists is itself a leak.
    if (!row || (row.fromUserId !== userId && row.toUserId !== userId)) {
      throw new NotFoundException('Payment not found');
    }
    return row;
  }

  private view(
    row: PaymentRow,
    recipient: ResolvedRecipient,
    scale: number,
    replayed: boolean,
  ): PaymentView {
    return {
      id: row.id,
      status: row.status,
      asset: row.asset,
      amount: toMajor(BigInt(row.amountMinor), scale),
      fee: toMajor(BigInt(row.feeMinor), scale),
      note: row.note,
      entryId: row.entryId,
      recipient: {
        userId: recipient.userId,
        displayName: recipient.displayName,
        tag: recipient.tag,
      },
      createdAt: row.createdAt.toISOString(),
      replayed,
    };
  }
}

export interface PaymentRow {
  id: string;
  kind: string;
  fromUserId: string;
  toUserId: string;
  asset: string;
  amountMinor: string;
  feeMinor: string;
  usdMinor: string;
  status: 'pending' | 'settled' | 'failed' | 'reversed';
  channel: 'tag' | 'email' | 'phone' | 'qr' | 'link' | 'contact';
  note: string | null;
  entryId: string | null;
  idempotencyKey: string;
  requestHash: string;
  traceId: string | null;
  failureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Fingerprint of what the caller asked for.
 *
 * Hashing the *resolved* recipient id rather than the typed handle is
 * deliberate: "@ali" and "ali@example.com" are the same payment if they resolve
 * to the same person, and a retry that switches between them should replay,
 * not 409.
 */
function fingerprint(
  toUserId: string,
  asset: string,
  amountMinor: bigint,
  note: string | undefined,
): string {
  return createHash('sha256')
    .update([toUserId, asset, amountMinor.toString(), note ?? ''].join('\u0000'))
    .digest('hex');
}
