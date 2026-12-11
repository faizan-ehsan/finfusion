import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { paymentsIiTemplates, toMajor, toMinor } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox, savedNumbers, topups } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { RiskService } from '../policy/risk.service.js';
import { PaymentsMetrics } from '../metrics/payments.metrics.js';
import { msisdnPseudoUserId } from '../policy/counterparty.js';
import { feeFromBps } from '../policy/fee.policy.js';
import { loadPaymentsEnv } from '../config/env.js';
import {
  MsisdnInvalidError,
  OperatorGateway,
  OperatorNotFoundError,
  OperatorOutageError,
  type Bundle,
  type Operator,
} from './operator.gateway.js';
import type { CreateTopupDto, SaveNumberDto } from './topups.dto.js';
import { limitedList, type Page } from '../common/pagination.js';

const SCALE = 2;

/**
 * An operator as a **client** sees it.
 *
 * The gateway's `Operator` is the internal one: it carries `minMinor`/`maxMinor`
 * as `bigint` and the prefix table detection uses. `listOperators` maps those to
 * major-unit strings and drops the rest, and until P4.11 that mapping existed
 * only as an inline object literal — so the shape a client receives was written
 * down nowhere, and the mobile model generator refused to guess at it.
 *
 * Declaring it here is the same discipline `BillView`, `TopupView` and
 * `PocketView` already follow: the view is part of the contract, so it is a
 * named exported type rather than whatever the mapper happens to produce.
 */
export interface OperatorView {
  id: string;
  name: string;
  /** ISO-3166 alpha-2. Anything other than the home country is international. */
  country: string;
  /** E.164 country calling code, without the `+`. */
  dialCode: string;
  prefixes: string[];
  /** Major units. The `*Minor` bigints stay inside the gateway. */
  minAmount: string;
  maxAmount: string;
  /** Sandbox triggers, present on the first row only — as the biller directory does. */
  triggers?: Record<string, string>;
}

/** A bundle as a client sees it — `priceMinor` mapped to a major-unit string. */
export interface BundleView {
  id: string;
  operatorId: string;
  name: string;
  kind: 'data' | 'calls' | 'sms' | 'hybrid';
  /** Human summary — "12 GB + 300 mins", already localised upstream. */
  summary: string;
  validityDays: number;
  price: string;
}

export interface TopupContext {
  userId: string;
  tier: string | undefined;
  hasStepUp: boolean;
  idempotencyKey: string;
}

export interface TopupView {
  id: string;
  operatorId: string;
  operatorName: string;
  msisdn: string;
  bundleId: string | null;
  bundleName: string | null;
  international: boolean;
  asset: string;
  /** What the operator receives. */
  amount: string;
  fee: string;
  /** amount + fee — what leaves the wallet. */
  total: string;
  status: string;
  operatorRef: string | null;
  entryId: string | null;
  createdAt: string;
  replayed: boolean;
}

/**
 * Mobile top-ups: balance recharges and bundles, local and international
 * (M04 §4, screens 39–40).
 *
 * ## The recipient is usually not the payer
 *
 * That single fact shapes most of what is here. A top-up is a gift more often
 * than not — a parent's phone, a sibling abroad — which is why the number is
 * the counterparty for risk purposes rather than the operator, why numbers are
 * saved with a label rather than assumed to be the user's own, and why nothing
 * checks that the number belongs to the account.
 *
 * ## It reuses S10, not a scheme of its own
 *
 * `docs/posting-schemes.md` §3c: a bill, a top-up and a donation are the same
 * movement — the user's balance falls, a settlement account owed to an outside
 * party rises, the platform keeps a fee. Only the settlement account and the
 * fee domain differ, and both are parameters. Writing a second scheme would
 * have produced two implementations free to drift.
 */
@Injectable()
export class TopupsService {
  private readonly logger = new Logger(TopupsService.name);
  private readonly env = loadPaymentsEnv();

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly operators: OperatorGateway,
    private readonly money: MoneyClient,
    private readonly risk: RiskService,
    private readonly metrics: PaymentsMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Catalogue -------------------------------------------------------------

  listOperators(country?: string): OperatorView[] {
    return this.operators.operators(country).map((o, i) => ({
      ...o,
      minAmount: toMajor(o.minMinor, SCALE),
      maxAmount: toMajor(o.maxMinor, SCALE),
      minMinor: undefined,
      maxMinor: undefined,
      // Sandbox triggers ride along once, as the biller directory does them,
      // rather than hiding in the source.
      ...(i === 0 ? { triggers: this.operators.triggers() } : {}),
    }));
  }

  listBundles(operatorId?: string, kind?: string): BundleView[] {
    return this.operators.bundles(operatorId, kind).map((b) => ({
      ...b,
      price: toMajor(b.priceMinor, SCALE),
      priceMinor: undefined,
    }));
  }

  /** What the number looks like it belongs to, and how sure we are. */
  detect(msisdn: string) {
    try {
      const { operator, confident, national } = this.operators.detect(msisdn);
      return {
        msisdn: this.operators.normalise(msisdn),
        national,
        confident,
        international: operator ? this.operators.isInternational(msisdn) : false,
        operator: operator
          ? {
              id: operator.id,
              name: operator.name,
              country: operator.country,
              minAmount: toMajor(operator.minMinor, SCALE),
              maxAmount: toMajor(operator.maxMinor, SCALE),
            }
          : null,
      };
    } catch (e) {
      throw this.translate(e as Error);
    }
  }

  // --- Buying ----------------------------------------------------------------

  /**
   * Buys a top-up.
   *
   * Ordering mirrors every other money-mover here: normalise → resolve →
   * price → risk → persist intent → post → complete. The intent row is written
   * before the ledger call and marked completed only after it returns, so a
   * crash in between leaves a question the retry path can answer rather than
   * money moved with no record of why.
   */
  async create(ctx: TopupContext, dto: CreateTopupDto): Promise<TopupView> {
    const asset = (dto.asset ?? 'USD').toUpperCase();
    const scale = await this.money.assetScale(asset);
    if (scale !== SCALE) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Top-ups are priced in two-decimal currencies; ${asset} has ${scale}.`,
        [{ field: 'asset', issue: 'unsupported_scale' }],
      );
    }

    // An amount or a bundle, never both. Both would mean two prices and a
    // silent decision about which one the user is charged.
    if ((dto.amount && dto.bundleId) || (!dto.amount && !dto.bundleId)) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        'Choose either an amount or a bundle.',
        [{ field: 'amount', issue: 'amount_or_bundle' }],
      );
    }

    let msisdn: string;
    let operator: Operator;
    let bundle: Bundle | null = null;
    let amountMinor: bigint;

    try {
      msisdn = this.operators.normalise(dto.msisdn);
      const detected = this.operators.detect(msisdn);
      // An explicit choice beats the guess. Detection is a prefix match and
      // portability makes it wrong sometimes; the person holding the phone
      // knows better than the prefix table.
      const chosen = dto.operatorId ? this.operators.findOperator(dto.operatorId) : detected.operator;
      if (!chosen) {
        throw new OperatorNotFoundError(
          dto.operatorId ? `Unknown operator: ${dto.operatorId}` : 'Could not work out the network for that number.',
        );
      }
      operator = chosen;

      if (dto.bundleId) {
        bundle = this.operators.findBundle(dto.bundleId) ?? null;
        if (!bundle) throw new NotFoundException(`Unknown bundle: ${dto.bundleId}`);
        if (bundle.operatorId !== operator.id) {
          throw new DomainError(
            ErrorCode.VALIDATION_ERROR,
            `That bundle belongs to a different network.`,
            [{ field: 'bundleId', issue: 'operator_mismatch' }],
          );
        }
        // Copied, not referenced: a repriced bundle must not rewrite what
        // somebody already paid.
        amountMinor = bundle.priceMinor;
      } else {
        amountMinor = toMinor(dto.amount!, scale);
        this.operators.assertTopupPossible(operator, msisdn, amountMinor);
      }

      // Bundles skip the amount range but still need the number to be live.
      if (bundle) this.assertNumberUsable(operator, msisdn);
    } catch (e) {
      throw this.translate(e as Error);
    }

    const feeMinor = feeFromBps(amountMinor, this.env.TOPUP_FEE_BPS);

    const existing = await this.findByKey(ctx.userId, ctx.idempotencyKey);
    if (existing) return this.view(existing, true);

    const decision = await this.risk.assess({
      senderId: ctx.userId,
      tier: ctx.tier,
      recipientId: msisdnPseudoUserId(msisdn),
      asset,
      amountMinor: amountMinor + feeMinor,
      hasStepUp: ctx.hasStepUp,
      channel: 'phone',
      kind: 'topup',
    });

    let row: TopupRow;
    try {
      const [created] = await this.db
        .insert(topups)
        .values({
          userId: ctx.userId,
          operatorId: operator.id,
          operatorName: operator.name,
          msisdn,
          bundleId: bundle?.id ?? null,
          bundleName: bundle?.name ?? null,
          international: operator.country !== 'PK',
          asset,
          amountMinor: amountMinor.toString(),
          feeMinor: feeMinor.toString(),
          usdMinor: decision.usdMinor.toString(),
          counterpartyId: msisdnPseudoUserId(msisdn),
          status: 'pending',
          idempotencyKey: ctx.idempotencyKey,
          traceId: TraceContext.get()?.traceId ?? null,
        })
        .returning();
      row = created;
    } catch (e) {
      if (!/topups_idem_uq|duplicate key/i.test((e as Error).message)) throw e;
      const winner = await this.findByKey(ctx.userId, ctx.idempotencyKey);
      if (!winner) throw e;
      return winner.status === 'pending' ? this.settle(winner, true) : this.view(winner, true);
    }

    if (dto.saveAs) await this.saveNumber(ctx.userId, { msisdn, label: dto.saveAs });

    return this.metrics.timeSend('topup', asset, () => this.settle(row, false));
  }

  private async settle(row: TopupRow, replayed: boolean): Promise<TopupView> {
    const amountMinor = BigInt(row.amountMinor);
    const feeMinor = BigInt(row.feeMinor);

    let entryId: string;
    try {
      const posted = await this.money.postEntry(
        paymentsIiTemplates.providerPayment(
          'topup',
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
        await this.fail(row.id, e.message);
        throw e;
      }
      // Anything else leaves the row `pending` deliberately: the money may or
      // may not have moved, and recording "failed" would be a statement we
      // cannot support. Retrying replays the same ledger key.
      this.logger.error(`topup ${row.id} left pending: ${(e as Error).message}`);
      throw e;
    }

    const operatorRef = this.operators.operatorReference(row.id);

    const completed = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(topups)
        .set({
          status: 'completed',
          entryId,
          operatorRef,
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(topups.id, row.id), eq(topups.status, 'pending')))
        .returning();

      if (!updated) {
        const [current] = await tx.select().from(topups).where(eq(topups.id, row.id)).limit(1);
        return current;
      }

      await tx.insert(outbox).values({
        topic: Topics.topup.completed,
        payload: buildEvent({
          type: Topics.topup.completed,
          aggregateId: row.id,
          traceId: row.traceId ?? TraceContext.get()?.traceId ?? row.id,
          actor: row.userId,
          payload: {
            topupId: row.id,
            userId: row.userId,
            operator: row.operatorId,
            // E.164 with the `+`, as the contract's "E.164" requires.
            msisdn: `+${row.msisdn}`,
            asset: row.asset,
            amount: toMajor(amountMinor, SCALE),
            fee: toMajor(feeMinor, SCALE),
            bundleId: row.bundleId,
            international: row.international,
            entryId,
          },
        }),
      });

      return updated;
    });

    return this.view(completed, replayed);
  }

  // --- History and saved numbers ---------------------------------------------

  /**
   * `capped + 1`, and the extra row is `meta.hasMore`.
   *
   * Doc 12 §4 requires the flag on every list, and over-fetching by one is the
   * only way to answer it without a second COUNT. The alternative — inferring
   * it from `rows.length === limit` — is wrong in precisely the case the flag
   * exists for, and a `hasMore: false` on a truncated list makes a client stop
   * and present part of a history as all of it.
   */
  async history(userId: string, limit = 20): Promise<Page<TopupView>> {
    const capped = Math.min(Math.max(limit, 1), 100);
    const rows = (await this.db
      .select()
      .from(topups)
      .where(eq(topups.userId, userId))
      .orderBy(desc(topups.createdAt))
      .limit(capped + 1)) as TopupRow[];
    return limitedList(
      rows.map((r) => this.view(r, false)),
      capped,
    );
  }

  async listNumbers(userId: string) {
    const rows = await this.db
      .select()
      .from(savedNumbers)
      .where(eq(savedNumbers.userId, userId))
      .orderBy(desc(savedNumbers.createdAt));
    return rows.map((r) => ({
      id: r.id,
      msisdn: r.msisdn,
      label: r.label,
      // Resolved fresh rather than stored: a number that ports to another
      // network should show the network it is on now.
      operator: this.safeDetect(r.msisdn),
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async saveNumber(userId: string, dto: SaveNumberDto) {
    let msisdn: string;
    try {
      msisdn = this.operators.normalise(dto.msisdn);
    } catch (e) {
      throw this.translate(e as Error);
    }
    const [saved] = await this.db
      .insert(savedNumbers)
      .values({ userId, msisdn, label: dto.label ?? null })
      // Re-saving with a new label renames it, which is what pressing save
      // again means. Failing would be pedantry.
      .onConflictDoUpdate({
        target: [savedNumbers.userId, savedNumbers.msisdn],
        set: { label: dto.label ?? null },
      })
      .returning();
    const row = saved;
    return { id: row.id, msisdn: row.msisdn, label: row.label, createdAt: row.createdAt.toISOString() };
  }

  async forgetNumber(userId: string, id: string): Promise<void> {
    const [deleted] = await this.db
      .delete(savedNumbers)
      .where(and(eq(savedNumbers.id, id), eq(savedNumbers.userId, userId)))
      .returning();
    if (!deleted) throw new NotFoundException('Saved number not found');
  }

  // --- Internals -------------------------------------------------------------

  private assertNumberUsable(operator: Operator, msisdn: string): void {
    // Reuses the range check's own trigger handling by asking for the minimum,
    // which every operator accepts — so this checks the number, not the amount.
    this.operators.assertTopupPossible(operator, msisdn, operator.minMinor);
  }

  private safeDetect(msisdn: string): { id: string; name: string } | null {
    try {
      const { operator } = this.operators.detect(msisdn);
      return operator ? { id: operator.id, name: operator.name } : null;
    } catch {
      return null;
    }
  }

  /**
   * Gateway errors become API errors, kept distinct.
   *
   * "The network is down", "that number does not exist" and "that amount is out
   * of range" lead a person to do three different things, and collapsing them
   * would make the simulator's most useful distinctions invisible at the edge.
   */
  private translate(e: Error): Error {
    if (e instanceof OperatorOutageError) {
      return new DomainError(ErrorCode.SERVICE_UNAVAILABLE, e.message, [
        { issue: 'operator_unavailable' },
      ]);
    }
    if (e instanceof OperatorNotFoundError) {
      return new DomainError(ErrorCode.NOT_FOUND, e.message, [
        { field: 'msisdn', issue: 'unknown_subscriber' },
      ]);
    }
    if (e instanceof MsisdnInvalidError) {
      return new DomainError(ErrorCode.VALIDATION_ERROR, e.message, [
        { field: 'msisdn', issue: 'invalid' },
      ]);
    }
    return e;
  }

  private async fail(id: string, reason: string): Promise<void> {
    await this.db
      .update(topups)
      .set({ status: 'failed', failureReason: reason, updatedAt: new Date() })
      .where(and(eq(topups.id, id), eq(topups.status, 'pending')));
  }

  private async findByKey(userId: string, key: string): Promise<TopupRow | undefined> {
    const [row] = await this.db
      .select()
      .from(topups)
      .where(and(eq(topups.userId, userId), eq(topups.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  private view(row: TopupRow, replayed: boolean): TopupView {
    const amountMinor = BigInt(row.amountMinor);
    const feeMinor = BigInt(row.feeMinor);
    return {
      id: row.id,
      operatorId: row.operatorId,
      operatorName: row.operatorName,
      // Displayed in E.164 with the `+`, which is how a phone number should be
      // shown once it has been normalised.
      msisdn: `+${row.msisdn}`,
      bundleId: row.bundleId,
      bundleName: row.bundleName,
      international: row.international,
      asset: row.asset,
      amount: toMajor(amountMinor, SCALE),
      fee: toMajor(feeMinor, SCALE),
      total: toMajor(amountMinor + feeMinor, SCALE),
      status: row.status,
      operatorRef: row.operatorRef,
      entryId: row.entryId,
      createdAt: row.createdAt.toISOString(),
      replayed,
    };
  }
}

interface TopupRow {
  id: string;
  userId: string;
  operatorId: string;
  operatorName: string;
  msisdn: string;
  bundleId: string | null;
  bundleName: string | null;
  international: boolean;
  asset: string;
  amountMinor: string;
  feeMinor: string;
  usdMinor: string;
  counterpartyId: string | null;
  status: 'pending' | 'completed' | 'failed';
  operatorRef: string | null;
  entryId: string | null;
  failureReason: string | null;
  idempotencyKey: string;
  traceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}
