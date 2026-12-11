import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, lte, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentsIiTemplates, templates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import {
  outbox,
  remittanceEvents,
  remittanceQuotes,
  remittanceRecipients,
  remittances,
} from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { RiskService } from '../policy/risk.service.js';
import { remitRecipientId } from '../policy/counterparty.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { loadPaymentsEnv } from '../config/env.js';
import { RemittanceGateway, type Corridor, type DeliveryMethod } from './remittance.gateway.js';
import { limitedList, type Page } from '../common/pagination.js';
import type {
  CreateRemittanceDto,
  QuoteRemittanceDto,
  ReleaseHoldDto,
  SaveRecipientDto,
  UpdateRecipientDto,
} from './remittance.dto.js';

export type RemittanceState =
  | 'quoted'
  | 'funded'
  | 'compliance_hold'
  | 'processing'
  | 'delivered'
  | 'refunded'
  | 'failed';

/** A probe large enough that even an asset worth a fraction of a cent keeps digits. */
const PROBE = 10n ** 12n;

/**
 * A delivery method as a client sees it.
 *
 * `available`, not the gateway's `enabled` — the rename is deliberate and it is
 * the sort of thing that gets lost when the shape lives only in a mapper. A
 * client asking "can I use cash pickup on this corridor" is asking about
 * availability to them, not about a gateway feature flag.
 */
export interface CorridorDeliveryView {
  method: 'wallet' | 'bank' | 'cash_pickup';
  estimatedMinutes: number;
  available: boolean;
}

/**
 * A corridor as a client sees it.
 *
 * The gateway's `Corridor` is internal: it carries `flatFeeMinor` as a `bigint`
 * and the enabled/disabled flags the pricing engine reads. `listCorridors` maps
 * it field by field, and until P4.11 that mapping was an inline object literal
 * — so the shape reaching screen 43 and mobile screen 32 was written down
 * nowhere, and the model generator refused to guess at it.
 */
export interface CorridorView {
  id: string;
  sendCountry: string;
  receiveCountry: string;
  sendAsset: string;
  receiveAsset: string;
  spreadBps: number;
  delivery: CorridorDeliveryView[];
  /** Sandbox triggers, on the first row only — as the biller directory does. */
  triggers?: Record<string, string>;
}

export interface QuoteOption {
  quoteId: string;
  delivery: DeliveryMethod;
  available: boolean;
  sendAmount: string;
  fee: string;
  receiveAmount: string;
  rate: string;
  midRate: string;
  spreadBps: number;
  estimatedMinutes: number;
  expiresAt: string;
}

export interface RemittanceView {
  id: string;
  corridorId: string;
  sendAsset: string;
  receiveAsset: string;
  delivery: DeliveryMethod;
  sendAmount: string;
  fee: string;
  receiveAmount: string;
  rate: string;
  recipientName: string;
  recipientDetail: string;
  status: RemittanceState;
  partnerRef: string | null;
  complianceReason: string | null;
  failureReason: string | null;
  createdAt: string;
  deliveredAt: string | null;
  /** The tracking timeline, in corridor-specific stage names (screen 44). */
  timeline: Array<{ status: string; stage: string | null; reason: string | null; at: string }>;
  /** Every stage this corridor will pass through, so the UI can show what is left. */
  stages: readonly string[];
}

/**
 * International remittance (M04 §4, screens 43–44).
 *
 * ## The rate a person is shown is the rate they get
 *
 * A quote is persisted with both the market mid rate and ours, and funding uses
 * the stored numbers rather than recomputing. Recomputing at confirm time would
 * make the figure on the review screen decorative — the exact practice
 * "Wise-style transparency" (P04 §Outputs) exists in reaction to. A quote that
 * has expired is refused rather than silently repriced, because a repriced
 * transfer is one the user never agreed to.
 *
 * ## Money is reserved before it is sent, and released whole if it is not
 *
 * S14 moves the **gross** — amount plus fee — into HELD at funding, so the user
 * cannot spend the fee while a corridor partner is acting on the instruction.
 * S15 then delivers as *two* entries, one per currency, because invariant I1 is
 * per-asset and neither leg could balance across the pair.
 *
 * If it does not go, the whole gross comes back, fee included: the fee buys
 * delivery, and charging for a delivery that did not happen is the kind of
 * thing that is defensible in a spreadsheet and indefensible to the sender.
 *
 * ## `compliance_hold` is a state, not a flavour of processing
 *
 * P4.1's contract comment argued this and the implementation honours it: a held
 * transfer stops visibly, tells the sender why, and waits for a human. Folding
 * it into `processing` would hide the one state that needs somebody to act.
 */
@Injectable()
export class RemittanceService {
  private readonly logger = new Logger(RemittanceService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly gateway: RemittanceGateway,
    private readonly money: MoneyClient,
    private readonly profiles: ProfileClient,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Corridors and quotes --------------------------------------------------

  listCorridors(sendAsset?: string, receiveCountry?: string): CorridorView[] {
    return this.gateway.corridors(sendAsset, receiveCountry).map((c, i) => ({
      id: c.id,
      sendCountry: c.sendCountry,
      receiveCountry: c.receiveCountry,
      sendAsset: c.sendAsset,
      receiveAsset: c.receiveAsset,
      spreadBps: c.spreadBps,
      delivery: c.delivery.map((d) => ({
        method: d.method,
        estimatedMinutes: d.estimatedMinutes,
        available: d.enabled,
      })),
      ...(i === 0 ? { triggers: this.gateway.triggers() } : {}),
    }));
  }

  /**
   * Prices a transfer, one option per delivery method.
   *
   * Returning every method rather than only the chosen one is what makes screen
   * 43's comparison table possible, and it is the honest shape: a person
   * choosing between "5 minutes for 1.29" and "a day for 0.99" is making the
   * trade-off the corridor actually offers. Each option gets its own quote id,
   * so whichever they pick is the price that was on screen.
   */
  async quote(userId: string, dto: QuoteRemittanceDto): Promise<{
    corridorId: string;
    sendAsset: string;
    receiveAsset: string;
    options: QuoteOption[];
  }> {
    const corridor = this.resolveCorridor(dto);
    const sendScale = await this.money.assetScale(corridor.sendAsset);
    const receiveScale = await this.money.assetScale(corridor.receiveAsset);

    let sendMinor: bigint;
    try {
      sendMinor = toMinor(dto.sendAmount, sendScale);
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [
        { field: 'sendAmount', issue: 'invalid_for_asset_scale' },
      ]);
    }
    if (sendMinor < corridor.minSendMinor || sendMinor > corridor.maxSendMinor) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `This corridor takes between ${toMajor(corridor.minSendMinor, sendScale)} and ` +
          `${toMajor(corridor.maxSendMinor, sendScale)} ${corridor.sendAsset}.`,
        [{ field: 'sendAmount', issue: 'outside_corridor_limits' }],
      );
    }

    const midRateMinor = await this.midRate(corridor, sendScale);
    const rateMinor = this.gateway.rateMinor(corridor, midRateMinor);
    const usdMinor = await this.money.usdValueMinor(corridor.sendAsset, sendMinor);
    const expiresAt = new Date(Date.now() + this.env.REMIT_QUOTE_TTL_SECONDS * 1000);

    const wanted = dto.delivery
      ? corridor.delivery.filter((d) => d.method === dto.delivery)
      : corridor.delivery;
    if (!wanted.length) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That delivery method is not offered here.', [
        { field: 'delivery', issue: 'not_offered' },
      ]);
    }

    const options: QuoteOption[] = [];
    for (const option of wanted) {
      const feeMinor = this.gateway.feeMinor(option, sendMinor);
      const receiveMinor = this.gateway.receiveMinor(sendMinor, feeMinor, rateMinor, sendScale);

      if (receiveMinor <= 0n) {
        // The fee has eaten the whole transfer. Refusing beats quoting a
        // delivery of nothing, which the corridor limits normally prevent but
        // a flat fee on a tiny amount can still produce.
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          'That amount does not cover the fee for this corridor.',
          [{ field: 'sendAmount', issue: 'below_fee' }],
        );
      }

      // Unavailable methods are priced and returned anyway, flagged. The UI
      // needs something to grey out, and "bank transfer, not available on this
      // corridor" is more use than an option that silently is not there.
      const [row] = await this.db
        .insert(remittanceQuotes)
        .values({
          userId,
          corridorId: corridor.id,
          sendAsset: corridor.sendAsset,
          receiveAsset: corridor.receiveAsset,
          delivery: option.method,
          sendMinor: sendMinor.toString(),
          feeMinor: feeMinor.toString(),
          receiveMinor: receiveMinor.toString(),
          midRateMinor: midRateMinor.toString(),
          rateMinor: rateMinor.toString(),
          spreadBps: corridor.spreadBps,
          estimatedMinutes: option.estimatedMinutes,
          usdMinor: usdMinor.toString(),
          expiresAt,
        })
        .returning();

      options.push({
        quoteId: (row as { id: string }).id,
        delivery: option.method,
        available: option.enabled,
        sendAmount: toMajor(sendMinor, sendScale),
        fee: toMajor(feeMinor, sendScale),
        receiveAmount: toMajor(receiveMinor, receiveScale),
        rate: toMajor(rateMinor, receiveScale),
        midRate: toMajor(midRateMinor, receiveScale),
        spreadBps: corridor.spreadBps,
        estimatedMinutes: option.estimatedMinutes,
        expiresAt: expiresAt.toISOString(),
      });
    }

    // One event per quote request, not per option: a person asked for a price
    // once. The cheapest available option represents it, because that is the
    // one a comparison table leads with.
    const lead = options.find((o) => o.available) ?? options[0];
    await this.db.insert(outbox).values({
      topic: Topics.remittance.quoted,
      payload: buildEvent({
        type: Topics.remittance.quoted,
        aggregateId: lead.quoteId,
        traceId: TraceContext.get()?.traceId ?? lead.quoteId,
        actor: userId,
        payload: {
          quoteId: lead.quoteId,
          userId,
          corridor: corridor.id,
          sendAsset: corridor.sendAsset,
          receiveAsset: corridor.receiveAsset,
          sendAmount: lead.sendAmount,
          receiveAmount: lead.receiveAmount,
          fee: lead.fee,
          rate: lead.rate,
          delivery: lead.delivery,
          estimatedMinutes: lead.estimatedMinutes,
          expiresAt: lead.expiresAt,
        },
      }),
    });

    return {
      corridorId: corridor.id,
      sendAsset: corridor.sendAsset,
      receiveAsset: corridor.receiveAsset,
      options,
    };
  }

  // --- Saved payees (screen 45) ----------------------------------------------

  /**
   * The address book, most recently used first.
   *
   * Ordering by use rather than by creation because the picker's job is to put
   * the person you are most likely sending to at the top, and that is almost
   * never the one you added most recently.
   */
  async listRecipients(userId: string, corridorId?: string) {
    const rows = (await this.db
      .select()
      .from(remittanceRecipients)
      .where(
        corridorId
          ? and(
              eq(remittanceRecipients.userId, userId),
              eq(remittanceRecipients.corridorId, corridorId),
            )
          : eq(remittanceRecipients.userId, userId),
      )
      .orderBy(sql`${remittanceRecipients.lastUsedAt} DESC NULLS LAST`)
      .limit(200)) as RecipientRow[];

    return rows.map((r) => this.recipientView(r));
  }

  async saveRecipient(userId: string, dto: SaveRecipientDto) {
    const corridor = this.gateway.find(dto.corridorId);
    if (!corridor) throw new NotFoundException(`Unknown corridor: ${dto.corridorId}`);

    // A recipient is only usable on the corridor they were saved for, so a
    // delivery method that corridor does not offer would save a payee who can
    // never be paid.
    const option = this.gateway.option(corridor, dto.delivery);
    if (!option) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `${corridor.id} does not offer that delivery method.`,
        [{ field: 'delivery', issue: 'not_offered' }],
      );
    }

    try {
      const [row] = await this.db
        .insert(remittanceRecipients)
        .values({
          userId,
          corridorId: corridor.id,
          delivery: dto.delivery,
          nickname: dto.nickname,
          fullName: dto.fullName,
          detail: dto.detail,
          bankName: dto.bankName ?? null,
        })
        .returning();
      return this.recipientView(row);
    } catch (e) {
      if (/remittance_recipients_uq|duplicate key/.test((e as Error).message)) {
        throw new DomainError(
          ErrorCode.CONFLICT,
          'That payee is already saved for this corridor.',
          [{ field: 'detail', issue: 'already_saved' }],
        );
      }
      throw e;
    }
  }

  /**
   * Renames a payee, or corrects a name or bank.
   *
   * **The destination itself cannot be edited.** Changing an IBAN in place would
   * silently redirect every future transfer to a payee somebody still recognises
   * by their nickname — the shape of an account-takeover, dressed as a typo fix.
   * Correcting one means adding the new destination and forgetting the old.
   */
  async updateRecipient(userId: string, id: string, dto: UpdateRecipientDto) {
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (dto.nickname !== undefined) patch.nickname = dto.nickname;
    if (dto.fullName !== undefined) patch.fullName = dto.fullName;
    if (dto.bankName !== undefined) patch.bankName = dto.bankName;

    const [row] = await this.db
      .update(remittanceRecipients)
      .set(patch)
      .where(and(eq(remittanceRecipients.id, id), eq(remittanceRecipients.userId, userId)))
      .returning();
    if (!row) throw new NotFoundException('Recipient not found');
    return this.recipientView(row);
  }

  /**
   * Forgets a payee.
   *
   * The transfers already sent to them keep their own snapshot of the name and
   * detail, and `remittances.recipient_id` is `ON DELETE SET NULL`, so history
   * survives. Forgetting an address book entry must not erase the record of
   * money that moved.
   */
  async forgetRecipient(userId: string, id: string): Promise<void> {
    const [row] = await this.db
      .delete(remittanceRecipients)
      .where(and(eq(remittanceRecipients.id, id), eq(remittanceRecipients.userId, userId)))
      .returning();
    if (!row) throw new NotFoundException('Recipient not found');
  }

  private recipientView(r: RecipientRow) {
    const corridor = this.gateway.find(r.corridorId);
    return {
      id: r.id,
      corridorId: r.corridorId,
      receiveCountry: corridor?.receiveCountry ?? null,
      receiveAsset: corridor?.receiveAsset ?? null,
      delivery: r.delivery,
      nickname: r.nickname,
      fullName: r.fullName,
      // Masked. A saved-payee list is read on a phone in public, and the full
      // account number adds nothing to recognising which payee this is — the
      // nickname already does that.
      detail: maskDestination(r.detail),
      bankName: r.bankName,
      lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    };
  }

  // --- Funding ---------------------------------------------------------------

  /**
   * Funds a quoted transfer: reserves the gross and hands it to the machine.
   *
   * The reservation happens here and the delivery happens later, on the job,
   * because a corridor takes minutes to days. That split is the reason S14 and
   * S15 are separate schemes rather than one entry.
   */
  async create(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean; idempotencyKey: string },
    dto: CreateRemittanceDto,
  ): Promise<RemittanceView> {
    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) return this.view(existing);

    const [quote] = (await this.db
      .select()
      .from(remittanceQuotes)
      .where(eq(remittanceQuotes.id, dto.quoteId))
      .limit(1)) as QuoteRow[];

    // Same message for "not yours" as for "no such quote", so this cannot be
    // used to discover which quote ids exist.
    if (!quote || quote.userId !== ctx.userId) throw new NotFoundException('Quote not found');

    if (quote.expiresAt.getTime() <= Date.now()) {
      throw new DomainError(
        ErrorCode.QUOTE_EXPIRED,
        'That price has expired. Please get a new quote — the rate may have moved.',
        [{ field: 'quoteId', issue: 'expired' }],
      );
    }

    const corridor = this.gateway.find(quote.corridorId);
    if (!corridor) throw new NotFoundException(`Unknown corridor: ${quote.corridorId}`);
    const option = this.gateway.option(corridor, quote.delivery);
    if (!option?.enabled) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'That delivery method is not available on this corridor right now.',
        [{ field: 'quoteId', issue: 'delivery_unavailable' }],
      );
    }

    // A saved payee, or a one-off. When saved, the name and detail come from
    // the row and any sent in the body are ignored — a client that could send a
    // saved id *and* override the account number would have found a way to make
    // the address book lie about where money went.
    const { recipientName, recipientDetail, savedId } = await this.resolveRecipient(
      ctx.userId,
      quote,
      dto,
    );

    // Wallet delivery has to name a real account — the row constraint requires
    // it, and a "wallet" transfer to nobody is a payable pretending to be a
    // credit.
    let recipientUserId: string | null = null;
    if (quote.delivery === 'wallet') {
      const resolved = await this.profiles.resolve(recipientDetail);
      recipientUserId = resolved.userId;
    }

    const sendMinor = BigInt(quote.sendMinor);
    const feeMinor = BigInt(quote.feeMinor);
    const grossMinor = sendMinor + feeMinor;

    await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: recipientUserId ?? remittancePseudoRecipient(quote.delivery, recipientDetail),
      asset: quote.sendAsset,
      amountMinor: grossMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'contact',
      kind: 'remittance',
    });

    let row: RemittanceRow;
    try {
      const [created] = await this.db
        .insert(remittances)
        .values({
          userId: ctx.userId,
          quoteId: quote.id,
          corridorId: quote.corridorId,
          sendAsset: quote.sendAsset,
          receiveAsset: quote.receiveAsset,
          delivery: quote.delivery,
          sendMinor: quote.sendMinor,
          feeMinor: quote.feeMinor,
          receiveMinor: quote.receiveMinor,
          rateMinor: quote.rateMinor,
          usdMinor: quote.usdMinor,
          // Snapshotted, always — even when it came from a saved payee. If the
          // transfer read through to the address book, renaming an entry would
          // rewrite who last year's transfers were sent to.
          recipientName,
          recipientDetail,
          recipientUserId,
          recipientId: savedId,
          status: 'funded',
          counterpartyId: recipientUserId ?? null,
          idempotencyKey: ctx.idempotencyKey,
          traceId: TraceContext.get()?.traceId ?? null,
          // Due immediately: the machine decides compliance and delivery, and a
          // transfer that sits for an interval before anything looks at it is a
          // transfer the sender watches doing nothing.
          nextAdvanceAt: new Date(),
        })
        .returning();
      row = created;
    } catch (e) {
      const message = (e as Error).message;
      if (/remittances_quote_uq/.test(message)) {
        throw new DomainError(
          ErrorCode.CONFLICT,
          'That quote has already been used for a transfer.',
          [{ field: 'quoteId', issue: 'already_funded' }],
        );
      }
      if (/remittances_idem_uq|duplicate key/.test(message)) {
        const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
        if (winner) return this.view(winner);
      }
      throw e;
    }

    return this.metrics.timeSend('remittance', quote.sendAsset, async () => {
      // S14 — reserve the gross. Posted after the row exists so a crash leaves
      // a question the machine can answer rather than money held with no record.
      try {
        const posted = await this.money.postEntry(
          paymentsIiTemplates.remittanceFund(
            ctx.userId,
            quote.sendAsset,
            sendMinor,
            feeMinor,
            row.id,
          ),
        );
        await this.db
          .update(remittances)
          .set({ fundEntryId: posted.entryId, updatedAt: new Date() })
          .where(eq(remittances.id, row.id));
      } catch (e) {
        if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
          await this.moveTo(row, 'failed', { reason: e.message, stage: 'Funding' });
          throw e;
        }
        this.logger.error(`remittance ${row.id} funding failed: ${(e as Error).message}`);
        throw e;
      }

      // Touched only once the money is actually reserved, so a refused transfer
      // does not reorder somebody's address book.
      if (savedId) {
        await this.db
          .update(remittanceRecipients)
          .set({ lastUsedAt: new Date() })
          .where(eq(remittanceRecipients.id, savedId));
      } else if (dto.saveAs) {
        // Saved after the fact, and failure is swallowed: a transfer that
        // succeeded must not be reported as failed because the address book
        // already held this payee.
        await this.saveRecipient(ctx.userId, {
          corridorId: quote.corridorId,
          delivery: quote.delivery,
          nickname: dto.saveAs,
          fullName: recipientName,
          detail: recipientDetail,
        }).catch(() => undefined);
      }

      await this.record(row.id, null, 'funded', 'Funded', null);
      await this.emitStatus(row, null, 'funded', null);

      const fresh = (await this.byId(row.id))!;
      return this.view(fresh);
    });
  }

  // --- The machine -----------------------------------------------------------

  /**
   * Advances every transfer that is due.
   *
   * Ordered by `next_advance_at` and capped, for the reason P4.3 learned on the
   * scheduler: an unordered LIMIT can return the same rows every tick and
   * starve the rest with nothing reporting it.
   */
  async advanceDue(now = new Date()): Promise<{ advanced: number; delivered: number; refunded: number }> {
    const due = (await this.db
      .select()
      .from(remittances)
      .where(
        and(
          sql`${remittances.status} IN ('funded','processing')`,
          sql`${remittances.nextAdvanceAt} IS NOT NULL`,
          lte(remittances.nextAdvanceAt, now),
        ),
      )
      .orderBy(asc(remittances.nextAdvanceAt))
      .limit(100)) as RemittanceRow[];

    let advanced = 0;
    let delivered = 0;
    let refunded = 0;

    for (const r of due) {
      try {
        const outcome = await this.advanceOne(r, now);
        if (outcome === 'delivered') delivered++;
        else if (outcome === 'refunded') refunded++;
        // Every non-idle outcome counts, including a move into `processing` and
        // a retry that only bumped the attempt count. Both write a timeline row
        // a person can see, and a caller told "0 advanced" while transfers were
        // moving would reasonably conclude the machine had stalled.
        if (outcome !== 'idle') advanced++;
      } catch (e) {
        // Per transfer, not per batch: one stuck corridor must not stop
        // everybody else's money moving.
        this.logger.error(`remittance ${r.id} advance failed: ${(e as Error).message}`);
      }
    }

    return { advanced, delivered, refunded };
  }

  private async advanceOne(
    r: RemittanceRow,
    now: Date,
  ): Promise<'delivered' | 'refunded' | 'moved' | 'idle'> {
    const corridor = this.gateway.find(r.corridorId);
    const option = corridor ? this.gateway.option(corridor, r.delivery) : undefined;

    if (r.status === 'funded') {
      const hold = this.gateway.complianceHold(r.recipientName, BigInt(r.usdMinor));
      if (hold) {
        // Stops here. No due time is set, because nothing automatic will move
        // it — that is the point of the state.
        await this.moveTo(r, 'compliance_hold', { reason: hold, stage: 'Compliance checks' });
        return 'moved';
      }
      await this.moveTo(r, 'processing', { stage: 'Sent to partner', dueIn: 0 });
      return 'moved';
    }

    // status === 'processing'
    if (this.gateway.partnerRejects(r.recipientName)) {
      await this.refund(r, 'The corridor partner declined this transfer.');
      return 'refunded';
    }

    if (this.gateway.partnerUnreachable(r.recipientName)) {
      const attempts = r.attempts + 1;
      if (attempts >= this.env.REMIT_MAX_ATTEMPTS) {
        await this.refund(r, 'The corridor partner could not be reached. Your money is back.');
        return 'refunded';
      }
      const backoff = this.env.REMIT_RETRY_BASE_SECONDS * 2 ** (attempts - 1);
      await this.db
        .update(remittances)
        .set({
          attempts,
          nextAdvanceAt: new Date(now.getTime() + backoff * 1000),
          updatedAt: now,
        })
        .where(eq(remittances.id, r.id));
      await this.record(r.id, 'processing', 'processing', 'Sent to partner', 'Partner unreachable — retrying');
      return 'moved';
    }

    await this.deliver(r, option?.stages.at(-1) ?? 'Paid out');
    return 'delivered';
  }

  /**
   * S15 — two entries, one per currency.
   *
   * Separate because invariant I1 is per-asset: neither leg could balance
   * across the pair, which is the same reason S3 splits an FX conversion.
   */
  private async deliver(r: RemittanceRow, stage: string): Promise<void> {
    const sendMinor = BigInt(r.sendMinor);
    const feeMinor = BigInt(r.feeMinor);
    const receiveMinor = BigInt(r.receiveMinor);

    const out = await this.money.postEntry(
      paymentsIiTemplates.remittanceDeliverOut(r.userId, r.sendAsset, sendMinor, feeMinor, r.id),
    );
    const inn = await this.money.postEntry(
      paymentsIiTemplates.remittanceDeliverIn(
        r.receiveAsset,
        receiveMinor,
        r.id,
        // A wallet recipient is credited directly; bank and cash pickup leave
        // the money owed to the delivery partner until they pay it out.
        r.recipientUserId,
      ),
    );

    await this.db.transaction(async (tx) => {
      await tx
        .update(remittances)
        .set({
          status: 'delivered',
          outEntryId: out.entryId,
          inEntryId: inn.entryId,
          partnerRef: this.gateway.partnerReference(r.id),
          deliveredAt: new Date(),
          nextAdvanceAt: null,
          updatedAt: new Date(),
        })
        .where(eq(remittances.id, r.id));

      await tx.insert(remittanceEvents).values({
        remittanceId: r.id,
        fromStatus: r.status,
        toStatus: 'delivered',
        stage,
        reason: null,
      });

      await tx.insert(outbox).values(this.statusEvent(r, r.status, 'delivered', null));
    });
  }

  /**
   * Releases the hold and gives back the **whole gross**, fee included.
   *
   * The fee buys delivery. Charging for a delivery that did not happen is
   * defensible in a spreadsheet and indefensible to the sender — the same
   * argument S8 makes about a returned bank transfer, and §3c about donations.
   */
  private async refund(r: RemittanceRow, reason: string): Promise<void> {
    const grossMinor = BigInt(r.sendMinor) + BigInt(r.feeMinor);
    const posted = await this.money.postEntry(
      templates.release(r.userId, r.sendAsset, grossMinor, `remit:${r.id}:refund`, r.id),
    );

    await this.db.transaction(async (tx) => {
      await tx
        .update(remittances)
        .set({
          status: 'refunded',
          refundEntryId: posted.entryId,
          failureReason: reason,
          nextAdvanceAt: null,
          updatedAt: new Date(),
        })
        .where(eq(remittances.id, r.id));

      await tx.insert(remittanceEvents).values({
        remittanceId: r.id,
        fromStatus: r.status,
        toStatus: 'refunded',
        stage: 'Refunded',
        reason,
      });

      await tx.insert(outbox).values(this.statusEvent(r, r.status, 'refunded', reason));
    });
  }

  /**
   * An operator's decision on a held transfer.
   *
   * Internal — a compliance hold that the sender could clear themselves would
   * not be a compliance control.
   */
  async decideHold(id: string, dto: ReleaseHoldDto): Promise<RemittanceView> {
    const r = await this.byId(id);
    if (!r) throw new NotFoundException('Remittance not found');
    if (r.status !== 'compliance_hold') {
      throw new DomainError(ErrorCode.CONFLICT, 'That transfer is not on hold.', [
        { issue: 'not_on_hold' },
      ]);
    }

    if (dto.decision === 'reject') {
      await this.refund(r, dto.note ?? 'Declined after compliance review.');
    } else {
      await this.moveTo(r, 'processing', {
        stage: 'Sent to partner',
        reason: dto.note ?? 'Cleared by compliance review.',
        dueIn: 0,
      });
    }
    return this.view((await this.byId(id))!);
  }

  // --- Reads -----------------------------------------------------------------

  async get(userId: string, id: string): Promise<RemittanceView> {
    const r = await this.byId(id);
    if (!r || r.userId !== userId) throw new NotFoundException('Remittance not found');
    return this.view(r);
  }

  /** `capped + 1` so `meta.hasMore` is measured — see `TopupsService.history`. */
  async list(userId: string, limit = 20): Promise<Page<RemittanceView>> {
    const capped = Math.min(Math.max(limit, 1), 100);
    const rows = (await this.db
      .select()
      .from(remittances)
      .where(eq(remittances.userId, userId))
      .orderBy(desc(remittances.createdAt))
      .limit(capped + 1)) as RemittanceRow[];
    return limitedList(await Promise.all(rows.map((r) => this.view(r))), capped);
  }

  // --- Internals -------------------------------------------------------------

  private resolveCorridor(dto: QuoteRemittanceDto): Corridor {
    const corridor = dto.corridorId
      ? this.gateway.find(dto.corridorId)
      : dto.sendAsset && dto.receiveCountry
        ? this.gateway.findByPair(dto.sendAsset, dto.receiveCountry)
        : undefined;
    if (!corridor) {
      throw new NotFoundException(
        dto.corridorId
          ? `Unknown corridor: ${dto.corridorId}`
          : 'No corridor for that currency and destination.',
      );
    }
    return corridor;
  }

  /**
   * Where the money is going: a saved payee, or what the body says.
   *
   * A saved id and a body detail are not merged. Whichever source is used
   * supplies **both** the name and the destination, so there is no request that
   * can pair one payee's name with another's account number.
   */
  private async resolveRecipient(
    userId: string,
    quote: QuoteRow,
    dto: CreateRemittanceDto,
  ): Promise<{ recipientName: string; recipientDetail: string; savedId: string | null }> {
    if (dto.recipientId) {
      const [saved] = (await this.db
        .select()
        .from(remittanceRecipients)
        .where(
          and(
            eq(remittanceRecipients.id, dto.recipientId),
            eq(remittanceRecipients.userId, userId),
          ),
        )
        .limit(1)) as RecipientRow[];

      // Same message for "not yours" as for "no such payee", so this cannot be
      // used to discover which recipient ids exist.
      if (!saved) throw new NotFoundException('Recipient not found');

      // A payee saved for one corridor is not a payout target on another: a
      // Pakistani bank account cannot receive a GB-NG transfer, and quoting one
      // would produce a price for a delivery that cannot happen.
      if (saved.corridorId !== quote.corridorId || saved.delivery !== quote.delivery) {
        throw new DomainError(
          ErrorCode.VALIDATION_ERROR,
          'That payee is saved for a different corridor or delivery method.',
          [{ field: 'recipientId', issue: 'corridor_mismatch' }],
        );
      }

      return { recipientName: saved.fullName, recipientDetail: saved.detail, savedId: saved.id };
    }

    if (!dto.recipientName || !dto.recipientDetail) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'Give either a saved recipientId, or a recipientName and recipientDetail.',
        [{ field: 'recipientId', issue: 'recipient_required' }],
      );
    }
    return {
      recipientName: dto.recipientName,
      recipientDetail: dto.recipientDetail,
      savedId: null,
    };
  }

  /**
   * The market mid rate, triangulated through USD.
   *
   * M02 anchors every asset to USD and exposes no cross-pair endpoint, so the
   * cross rate is derived rather than invented here: value a large probe of
   * each side in USD and divide. The probes cancel exactly, so this is integer
   * arithmetic end to end and no float ever touches a rate (ADR-006).
   *
   * Returns receive-asset *minor* units per one send-asset *major* unit, which
   * is the shape a person reads on a quote: "1 GBP = 352.77 PKR".
   */
  private async midRate(corridor: Corridor, sendScale: number): Promise<bigint> {
    const [usdForSend, usdForReceive] = await Promise.all([
      this.money.usdValueMinor(corridor.sendAsset, PROBE),
      this.money.usdValueMinor(corridor.receiveAsset, PROBE),
    ]);
    if (usdForReceive <= 0n) {
      throw new DomainError(
        ErrorCode.SERVICE_UNAVAILABLE,
        `No rate available for ${corridor.receiveAsset} right now.`,
        [{ issue: 'no_rate' }],
      );
    }
    return (usdForSend * 10n ** BigInt(sendScale)) / usdForReceive;
  }

  private async moveTo(
    r: RemittanceRow,
    to: RemittanceState,
    o: { stage?: string; reason?: string; dueIn?: number },
  ): Promise<void> {
    const now = new Date();
    await this.db.transaction(async (tx) => {
      await tx
        .update(remittances)
        .set({
          status: to,
          ...(to === 'compliance_hold' ? { complianceReason: o.reason ?? null } : {}),
          ...(to === 'failed' ? { failureReason: o.reason ?? null } : {}),
          nextAdvanceAt:
            o.dueIn === undefined ? null : new Date(now.getTime() + (o.dueIn ?? 0) * 1000),
          updatedAt: now,
        })
        .where(eq(remittances.id, r.id));

      await tx.insert(remittanceEvents).values({
        remittanceId: r.id,
        fromStatus: r.status,
        toStatus: to,
        stage: o.stage ?? null,
        reason: o.reason ?? null,
      });

      await tx.insert(outbox).values(this.statusEvent(r, r.status, to, o.reason ?? null));
    });

    /*
     * `remittance latency` — M04 §Observability, added in P4.8's audit.
     *
     * Observed only on a terminal state, and measured from `createdAt`, because
     * the question an operator asks is "how long does the GB→PK corridor take
     * end to end?" — not how long one hop took. Intermediate transitions would
     * report the same transfer several times at partial durations and make the
     * histogram meaningless.
     *
     * Labelled by corridor and outcome: a corridor whose *delivered* times are
     * fine while its *refunded* times climb is a partner timing out, and that
     * is a different problem from one that is simply slow.
     *
     * Outside the transaction, like the payout counter: an observation that
     * rolled back would still be in the histogram.
     */
    if (to === 'delivered' || to === 'refunded' || to === 'failed') {
      this.metrics.remittanceLatency.observe(
        { corridor: r.corridorId, outcome: to },
        (now.getTime() - r.createdAt.getTime()) / 1000,
      );
    }
  }

  private statusEvent(
    r: RemittanceRow,
    from: RemittanceState | null,
    to: RemittanceState,
    reason: string | null,
  ) {
    return {
      topic: Topics.remittance.statusChanged,
      payload: buildEvent({
        type: Topics.remittance.statusChanged,
        aggregateId: r.id,
        traceId: r.traceId ?? TraceContext.get()?.traceId ?? r.id,
        actor: r.userId,
        payload: {
          remittanceId: r.id,
          userId: r.userId,
          corridor: r.corridorId,
          from: from ?? 'quoted',
          to,
          reason,
        },
      }),
    };
  }

  private async emitStatus(
    r: RemittanceRow,
    from: RemittanceState | null,
    to: RemittanceState,
    reason: string | null,
  ): Promise<void> {
    await this.db.insert(outbox).values(this.statusEvent(r, from, to, reason));
  }

  private async record(
    remittanceId: string,
    from: RemittanceState | null,
    to: RemittanceState,
    stage: string | null,
    reason: string | null,
  ): Promise<void> {
    await this.db.insert(remittanceEvents).values({ remittanceId, fromStatus: from, toStatus: to, stage, reason });
  }

  private async byId(id: string): Promise<RemittanceRow | undefined> {
    const [row] = await this.db.select().from(remittances).where(eq(remittances.id, id)).limit(1);
    return row;
  }

  private async findByKey(userId: string, key: string): Promise<RemittanceRow | undefined> {
    const [row] = await this.db
      .select()
      .from(remittances)
      .where(and(eq(remittances.userId, userId), eq(remittances.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private async view(r: RemittanceRow): Promise<RemittanceView> {
    const corridor = this.gateway.find(r.corridorId);
    const option = corridor ? this.gateway.option(corridor, r.delivery) : undefined;
    const sendScale = await this.money.assetScale(r.sendAsset).catch(() => 2);
    const receiveScale = await this.money.assetScale(r.receiveAsset).catch(() => 2);

    const events = await this.db
      .select()
      .from(remittanceEvents)
      .where(eq(remittanceEvents.remittanceId, r.id))
      .orderBy(asc(remittanceEvents.occurredAt));

    return {
      id: r.id,
      corridorId: r.corridorId,
      sendAsset: r.sendAsset,
      receiveAsset: r.receiveAsset,
      delivery: r.delivery,
      sendAmount: toMajor(BigInt(r.sendMinor), sendScale),
      fee: toMajor(BigInt(r.feeMinor), sendScale),
      receiveAmount: toMajor(BigInt(r.receiveMinor), receiveScale),
      rate: toMajor(BigInt(r.rateMinor), receiveScale),
      recipientName: r.recipientName,
      recipientDetail: r.recipientDetail,
      status: r.status,
      partnerRef: r.partnerRef,
      complianceReason: r.complianceReason,
      failureReason: r.failureReason,
      createdAt: r.createdAt.toISOString(),
      deliveredAt: r.deliveredAt ? r.deliveredAt.toISOString() : null,
      timeline: events.map((e) => ({
        status: e.toStatus,
        stage: e.stage,
        reason: e.reason,
        at: e.occurredAt.toISOString(),
      })),
      stages: option?.stages ?? [],
    };
  }
}

/**
 * A stable counterparty id for a recipient who is not a FinFusion user.
 *
 * Bank and cash-pickup recipients have no account, so the risk service — which
 * reasons about counterparties as user ids — needs something consistent to key
 * on. Same derivation as bank beneficiaries and billers; see
 * `policy/counterparty.ts` for why it is one function and not four.
 */
function remittancePseudoRecipient(delivery: DeliveryMethod, detail: string): string {
  return remitRecipientId(`${delivery}:${detail}`);
}

/**
 * Shows enough of a destination to recognise it, and no more.
 *
 * The last four characters, because that is what every bank statement and card
 * receipt shows and it is what people actually check against. A saved-payee
 * list is read on a phone in public; the nickname is what identifies the row,
 * so the full IBAN on screen adds recognition value of roughly zero against a
 * real shoulder-surfing cost.
 *
 * A wallet handle is left whole — `@ayesha` masked to `esha` identifies nobody,
 * and a public tag is not a secret in the first place.
 */
function maskDestination(detail: string): string {
  if (detail.startsWith('@')) return detail;
  if (detail.length <= 4) return detail;
  return `••••${detail.slice(-4)}`;
}

interface QuoteRow {
  id: string;
  userId: string;
  corridorId: string;
  sendAsset: string;
  receiveAsset: string;
  delivery: DeliveryMethod;
  sendMinor: string;
  feeMinor: string;
  receiveMinor: string;
  midRateMinor: string;
  rateMinor: string;
  spreadBps: number;
  estimatedMinutes: number;
  usdMinor: string;
  expiresAt: Date;
  createdAt: Date;
}

interface RecipientRow {
  id: string;
  userId: string;
  corridorId: string;
  delivery: DeliveryMethod;
  nickname: string;
  fullName: string;
  detail: string;
  bankName: string | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface RemittanceRow {
  id: string;
  userId: string;
  quoteId: string;
  corridorId: string;
  sendAsset: string;
  receiveAsset: string;
  delivery: DeliveryMethod;
  sendMinor: string;
  feeMinor: string;
  receiveMinor: string;
  rateMinor: string;
  usdMinor: string;
  recipientName: string;
  recipientDetail: string;
  recipientUserId: string | null;
  status: RemittanceState;
  counterpartyId: string | null;
  partnerRef: string | null;
  failureReason: string | null;
  complianceReason: string | null;
  fundEntryId: string | null;
  outEntryId: string | null;
  inEntryId: string | null;
  refundEntryId: string | null;
  attempts: number;
  nextAdvanceAt: Date | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
}
