import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent, type EventEnvelope } from '@finfusion/events';
import { toMinor } from '@finfusion/ledger-kit';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { cardActivity, merchantPayments, merchantRefunds, merchantWithdrawals } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { RiskService } from '../policy/risk.service.js';
import { InsightsService } from '../insights/insights.service.js';
import { KycClient } from '../clients/kyc.client.js';

export interface MerchantPaymentDecision {
  paymentId: string;
  status: 'pending' | 'completed' | 'failed';
  usdMinor: string;
  /** True when this answered a retry with the first decision. */
  replayed: boolean;
}

export interface MerchantPaymentAuthorization {
  paymentId: string;
  userId: string;
  /** From the customer's token at a checkout; absent for a mandate charge, and then looked up. */
  tier: string | undefined;
  hasStepUp: boolean;
  merchantId: string;
  merchantName: string;
  source: string;
  description: string | null;
  asset: string;
  amountMinor: bigint;
}

type CardKind = 'capture' | 'refund' | 'chargeback' | 'chargeback_reversal';
const CARD_TOPICS: Record<string, { kind: CardKind; ref: string }> = {
  [Topics.card.captured]: { kind: 'capture', ref: 'captureId' },
  [Topics.card.refunded]: { kind: 'refund', ref: 'refundId' },
  [Topics.card.chargebackOpened]: { kind: 'chargeback', ref: 'chargebackId' },
  // P6.8 (S30): the merchant won; the chargeback's money leaves the wallet again.
  [Topics.card.chargebackReversed]: { kind: 'chargeback_reversal', ref: 'chargebackId' },
};

/**
 * The customer's side of paying a FinFusion merchant (M06), and card money
 * movements for the feed.
 *
 * The merchant service decides and posts the payment; this service answers the
 * two questions only it can — *may this customer send this much right now?*
 * (tier limits, velocity, step-up: `RiskService`, the single gate every
 * outgoing movement passes) and *what does their history say?* (the feed).
 */
@Injectable()
export class MerchantPaymentsService {
  private readonly logger = new Logger(MerchantPaymentsService.name);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly risk: RiskService,
    private readonly money: MoneyClient,
    private readonly insights: InsightsService,
    private readonly kyc: KycClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * Checks the customer's limits and records the payment as pending, so it
   * counts against those limits from this moment — two checkouts at once cannot
   * both squeeze under a limit only one fits. Idempotent on the payment id: a
   * retry answers with the first decision instead of assessing twice.
   */
  async authorize(input: MerchantPaymentAuthorization): Promise<MerchantPaymentDecision> {
    const [existing] = await this.db.select().from(merchantPayments).where(eq(merchantPayments.id, input.paymentId)).limit(1);
    if (existing) {
      if (existing.userId !== input.userId || existing.merchantId !== input.merchantId) {
        throw new DomainError(ErrorCode.IDEMPOTENCY_CONFLICT, 'This payment id belongs to a different payment.');
      }
      if (existing.status === 'failed') {
        throw new DomainError(ErrorCode.CONFLICT, `This payment already failed: ${existing.failureReason}`);
      }
      return { paymentId: existing.id, status: existing.status, usdMinor: existing.usdMinor, replayed: true };
    }

    // A checkout carries the customer's tier from their token. A charge on a
    // saved mandate has no customer present and no token, so the tier is
    // looked up — never left undefined, which would silently mean tier0.
    const tier = input.tier ?? (await this.kyc.tierOf(input.userId));

    const decision = await this.risk.assess({
      senderId: input.userId,
      tier,
      recipientId: input.merchantId,
      asset: input.asset,
      amountMinor: input.amountMinor,
      hasStepUp: input.hasStepUp,
      channel: 'merchant',
      kind: 'merchant',
    });

    const [row] = await this.db
      .insert(merchantPayments)
      .values({
        id: input.paymentId,
        userId: input.userId,
        merchantId: input.merchantId,
        merchantName: input.merchantName,
        counterpartyId: input.merchantId,
        source: input.source,
        description: input.description,
        asset: input.asset,
        amountMinor: input.amountMinor.toString(),
        usdMinor: decision.usdMinor.toString(),
      })
      .onConflictDoNothing()
      .returning();
    // Lost a race with a retry of itself: the winner's row is the answer.
    if (!row) return this.authorize(input);
    return { paymentId: row.id, status: row.status, usdMinor: row.usdMinor, replayed: false };
  }

  async complete(paymentId: string, entryId: string) {
    const [row] = await this.db
      .update(merchantPayments)
      .set({ status: 'completed', entryId, completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(merchantPayments.id, paymentId), eq(merchantPayments.status, 'pending')))
      .returning();
    if (!row) return this.settledAs(paymentId, 'completed');
    // Into the budget's donut. These movements have no event of their own in
    // this service, so the seam the relay uses for everything else is called
    // here instead. Never throws — a missing category is a gap in a chart, not
    // a reason to fail a payment that already moved.
    await this.insights.categorizeById(row.userId, row.id);
    return { paymentId, status: row.status };
  }

  /** A payment that did not happen stops counting against the customer's limits. */
  async fail(paymentId: string, reason: string) {
    const [row] = await this.db
      .update(merchantPayments)
      .set({ status: 'failed', failureReason: reason.slice(0, 300), updatedAt: new Date() })
      .where(and(eq(merchantPayments.id, paymentId), eq(merchantPayments.status, 'pending')))
      .returning();
    if (row) return { paymentId, status: row.status };
    return this.settledAs(paymentId, 'failed');
  }

  /** A refund reaching the customer's wallet, for their feed. Idempotent on the refund id. */
  async recordRefund(paymentId: string, input: { refundId: string; amountMinor: bigint; entryId: string }) {
    const [payment] = await this.db.select().from(merchantPayments).where(eq(merchantPayments.id, paymentId)).limit(1);
    if (!payment) throw new DomainError(ErrorCode.NOT_FOUND, 'Merchant payment not found');
    if (payment.status !== 'completed') throw new DomainError(ErrorCode.CONFLICT, 'Only a completed payment can be refunded');
    await this.db
      .insert(merchantRefunds)
      .values({
        id: input.refundId,
        paymentId,
        userId: payment.userId,
        merchantId: payment.merchantId,
        merchantName: payment.merchantName,
        asset: payment.asset,
        amountMinor: input.amountMinor.toString(),
        entryId: input.entryId,
      })
      .onConflictDoNothing();
    await this.insights.categorizeById(payment.userId, input.refundId);
    return { refundId: input.refundId, paymentId };
  }

  /**
   * A business's withdrawal reaching its owner's wallet (S29), for the owner's
   * feed. Idempotent on the withdrawal id: the merchant service tells this
   * service again until it hears back, and a second telling lists it once.
   */
  async recordWithdrawal(input: {
    withdrawalId: string;
    userId: string;
    merchantId: string;
    merchantName: string;
    asset: string;
    amountMinor: bigint;
    entryId: string;
  }) {
    const rows = await this.db
      .insert(merchantWithdrawals)
      .values({
        id: input.withdrawalId,
        userId: input.userId,
        merchantId: input.merchantId,
        merchantName: input.merchantName,
        asset: input.asset,
        amountMinor: input.amountMinor.toString(),
        entryId: input.entryId,
      })
      .onConflictDoNothing()
      .returning({ id: merchantWithdrawals.id });
    if (rows.length === 0) {
      const [existing] = await this.db.select().from(merchantWithdrawals).where(eq(merchantWithdrawals.id, input.withdrawalId)).limit(1);
      if (existing && (existing.userId !== input.userId || existing.amountMinor !== input.amountMinor.toString())) {
        throw new DomainError(ErrorCode.IDEMPOTENCY_CONFLICT, 'This withdrawal id belongs to a different withdrawal.');
      }
      return { withdrawalId: input.withdrawalId, stored: false };
    }
    await this.insights.categorizeById(input.userId, input.withdrawalId);
    return { withdrawalId: input.withdrawalId, stored: true };
  }

  /**
   * One card event into the feed's projection. Validated against its published
   * contract first — this is a sink for another service's events, and a payload
   * that does not match is refused loudly rather than stored half-read.
   * Idempotent twice over: on the envelope id, and on the capture/refund/
   * chargeback id.
   */
  async ingestCardEvent(envelope: EventEnvelope): Promise<{ stored: boolean }> {
    const spec = CARD_TOPICS[envelope?.type];
    if (!spec) throw new DomainError(ErrorCode.VALIDATION_ERROR, `Not a card money movement: ${String(envelope?.type)}`);
    const check = validateEvent(envelope.type, envelope);
    if (!check.ok) throw new DomainError(ErrorCode.VALIDATION_ERROR, `Card event rejected (${check.where}): ${check.message}`);

    const p = envelope.payload as Record<string, string | undefined>;
    const scale = await this.money.assetScale(p.asset!);
    // A reversal (S30) takes back what the cardholder still had — `collected` —
    // and books the rest to the issuer's losses. The feed shows what left the
    // wallet, and a reversal that collected nothing left nothing to show.
    const amountMinor = toMinor(spec.kind === 'chargeback_reversal' ? p.collected! : p.amount!, scale);
    if (amountMinor === 0n) return { stored: false };
    const rows = await this.db
      .insert(cardActivity)
      .values({
        eventId: envelope.id,
        kind: spec.kind,
        refId: p[spec.ref]!,
        userId: p.userId!,
        cardId: p.cardId!,
        cardLast4: p.cardLast4 ?? null,
        merchantName: p.merchantName ?? null,
        asset: p.asset!,
        amountMinor: amountMinor.toString(),
        entryId: p.entryId ?? null,
        occurredAt: new Date(envelope.occurredAt),
      })
      .onConflictDoNothing()
      .returning({ id: cardActivity.eventId });
    if (rows.length === 0) {
      this.logger.debug(`card event ${envelope.id} already recorded`);
      return { stored: false };
    }
    await this.insights.categorizeById(p.userId!, envelope.id);
    return { stored: true };
  }

  private async settledAs(paymentId: string, wanted: 'completed' | 'failed') {
    const [row] = await this.db.select().from(merchantPayments).where(eq(merchantPayments.id, paymentId)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Merchant payment not found');
    if (row.status !== wanted) {
      throw new DomainError(ErrorCode.CONFLICT, `This payment is already ${row.status}.`);
    }
    return { paymentId, status: row.status };
  }
}
