import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentsIiTemplates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { donations, outbox } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { RiskService } from '../policy/risk.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { causePseudoUserId } from '../policy/counterparty.js';
import { OperatorGateway } from '../topups/operator.gateway.js';
import type { CreateDonationDto } from '../topups/topups.dto.js';
import { limitedList, type Page } from '../common/pagination.js';

const SCALE = 2;

export interface DonationView {
  id: string;
  causeId: string;
  causeName: string;
  asset: string;
  amount: string;
  anonymous: boolean;
  recurring: boolean;
  status: string;
  entryId: string | null;
  createdAt: string;
  replayed: boolean;
}

/**
 * Charitable donations (M04 §4, screen 41).
 *
 * ## No fee, and no way to add one
 *
 * `docs/posting-schemes.md` §3c states it as product: charging a platform fee
 * on money a person is giving away is defensible in a spreadsheet and
 * indefensible to the donor. It is enforced rather than intended —
 * `providerPayment('donation', …)` throws if a fee is passed, and there is no
 * `DONATION_FEE_BPS` setting for anybody to turn on. The absence of the knob
 * *is* the decision.
 *
 * ## Anonymous means anonymous to the cause
 *
 * Never to us. The donation still carries a user id, still counts against the
 * donor's limits, and the receipt still names them — a donation receipt with no
 * name on it is useless for the one thing people keep them for. What
 * `anonymous` suppresses is the donor's name reaching the cause, which is the
 * only place the promise was ever made.
 */
@Injectable()
export class DonationsService {
  private readonly logger = new Logger(DonationsService.name);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly catalogue: OperatorGateway,
    private readonly money: MoneyClient,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  listCauses(category?: string) {
    return this.catalogue.causes(category).map((c) => ({
      ...c,
      suggested: c.suggestedMinor.map((m) => toMajor(m, SCALE)),
      suggestedMinor: undefined,
    }));
  }

  async donate(
    ctx: { userId: string; tier: string | undefined; hasStepUp: boolean; idempotencyKey: string },
    dto: CreateDonationDto,
  ): Promise<DonationView> {
    const cause = this.catalogue.findCause(dto.causeId);
    if (!cause) throw new NotFoundException(`Unknown cause: ${dto.causeId}`);

    const asset = (dto.asset ?? 'USD').toUpperCase();
    const scale = await this.money.assetScale(asset);
    if (scale !== SCALE) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Donations are taken in two-decimal currencies; ${asset} has ${scale}.`,
        [{ field: 'asset', issue: 'unsupported_scale' }],
      );
    }

    // Refused rather than stored and ignored.
    //
    // The column, the DTO field and the event contract all carry `recurring`,
    // and nothing repeats a donation — there is no scheduler for it, and the
    // P2P scheduler cannot be reused because it sends to a *user*. So a person
    // could tick "monthly", see it accepted, and never donate again.
    //
    // Screen 41 lists the recurring option under Notes rather than Functions,
    // so deferring it is within scope; silently accepting it is not. A flag
    // that does nothing is worse than an absent one, because the absent one
    // does not make a promise. Tracked in docs/known-gaps.md.
    if (dto.recurring) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'Recurring donations are not available yet — this one can be given now, and we will not set up a repeat.',
        [{ field: 'recurring', issue: 'not_implemented' }],
      );
    }

    let amountMinor: bigint;
    try {
      amountMinor = toMinor(dto.amount, scale);
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [
        { field: 'amount', issue: 'invalid_for_asset_scale' },
      ]);
    }
    if (amountMinor <= 0n) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A donation must be more than zero', [
        { field: 'amount', issue: 'must_be_positive' },
      ]);
    }

    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) return this.view(existing, true);

    const decision = await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: causePseudoUserId(cause.id),
      asset,
      amountMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'contact',
      kind: 'donation',
    });

    let row: DonationRow;
    try {
      const [created] = await this.db
        .insert(donations)
        .values({
          userId: ctx.userId,
          causeId: cause.id,
          causeName: cause.name,
          asset,
          amountMinor: amountMinor.toString(),
          usdMinor: decision.usdMinor.toString(),
          counterpartyId: causePseudoUserId(cause.id),
          anonymous: dto.anonymous ?? false,
          recurring: dto.recurring ?? false,
          status: 'pending',
          idempotencyKey: ctx.idempotencyKey,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();
      row = created;
    } catch (e) {
      if (!/donations_idem_uq|duplicate key/i.test((e as Error).message)) throw e;
      const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
      if (!winner) throw e;
      return winner.status === 'pending' ? this.settle(winner, true) : this.view(winner, true);
    }

    return this.metrics.timeSend('donation', asset, () => this.settle(row, false));
  }

  private async settle(row: DonationRow, replayed: boolean): Promise<DonationView> {
    const amountMinor = BigInt(row.amountMinor);

    let entryId: string;
    try {
      const posted = await this.money.postEntry(
        // Zero fee, passed explicitly. The template refuses a non-zero one for
        // a donation, so this argument is the decision being restated where
        // somebody editing the call will see it.
        paymentsIiTemplates.providerPayment('donation', row.userId, row.asset, amountMinor, 0n, row.id),
      );
      entryId = posted.entryId;
    } catch (e) {
      if (e instanceof DomainError && e.code === ErrorCode.INSUFFICIENT_FUNDS) {
        await this.fail(row.id, e.message);
        throw e;
      }
      this.logger.error(`donation ${row.id} left pending: ${(e as Error).message}`);
      throw e;
    }

    const completed = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(donations)
        .set({ status: 'completed', entryId, completedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(donations.id, row.id), eq(donations.status, 'pending')))
        .returning();

      if (!updated) {
        const [current] = await tx.select().from(donations).where(eq(donations.id, row.id)).limit(1);
        return current;
      }

      await tx.insert(outbox).values({
        topic: Topics.topup.donationMade,
        payload: buildEvent({
          type: Topics.topup.donationMade,
          aggregateId: row.id,
          traceId: row.traceId ?? TraceContext.get()?.traceId ?? row.id,
          actor: row.userId,
          payload: {
            donationId: row.id,
            userId: row.userId,
            causeId: row.causeId,
            causeName: row.causeName,
            asset: row.asset,
            amount: toMajor(amountMinor, SCALE),
            anonymous: row.anonymous,
            recurring: row.recurring,
            entryId,
          },
        }),
      });

      return updated;
    });

    return this.view(completed, replayed);
  }

  /** `capped + 1` so `meta.hasMore` is measured — see `TopupsService.history`. */
  async history(userId: string, limit = 20): Promise<Page<DonationView>> {
    const capped = Math.min(Math.max(limit, 1), 100);
    const rows = (await this.db
      .select()
      .from(donations)
      .where(eq(donations.userId, userId))
      .orderBy(desc(donations.createdAt))
      .limit(capped + 1)) as DonationRow[];
    return limitedList(
      rows.map((r) => this.view(r, false)),
      capped,
    );
  }

  private async fail(id: string, reason: string): Promise<void> {
    await this.db
      .update(donations)
      .set({ status: 'failed', failureReason: reason, updatedAt: new Date() })
      .where(and(eq(donations.id, id), eq(donations.status, 'pending')));
  }

  private async findByKey(userId: string, key: string): Promise<DonationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(donations)
      .where(and(eq(donations.userId, userId), eq(donations.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private view(row: DonationRow, replayed: boolean): DonationView {
    return {
      id: row.id,
      causeId: row.causeId,
      causeName: row.causeName,
      asset: row.asset,
      amount: toMajor(BigInt(row.amountMinor), SCALE),
      anonymous: row.anonymous,
      recurring: row.recurring,
      status: row.status,
      entryId: row.entryId,
      createdAt: row.createdAt.toISOString(),
      replayed,
    };
  }
}

interface DonationRow {
  id: string;
  userId: string;
  causeId: string;
  causeName: string;
  asset: string;
  amountMinor: string;
  usdMinor: string;
  counterpartyId: string | null;
  anonymous: boolean;
  recurring: boolean;
  status: 'pending' | 'completed' | 'failed';
  entryId: string | null;
  failureReason: string | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}
