import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, ilike, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { DB, type MerchantDb } from '../db/db.module.js';
import type { Executor } from '../db/executor.js';
import {
  checkoutSessions,
  customers,
  merchants,
  paymentMandates,
  payments,
  PLAN_INTERVALS,
  plans,
  subscriptionActivity,
  subscriptionCycles,
  subscriptionSettings,
  subscriptions,
  SUBSCRIPTION_STATUSES,
  type KeyMode,
  type PaymentMethod,
  type PlanInterval,
  type SubscriptionStatus,
} from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { CardClient } from '../clients/card.client.js';
import { loadMerchantEnv } from '../config/env.js';
import { keyFromHex, randomBase62, seal } from '../crypto/secrets.js';
import { enqueueEvent } from '../events/outbox.js';
import { AcquiringService, networkProfile, TEST_OUTCOMES, type TestOutcome } from '../acquiring/acquiring.service.js';
import { CustomersService, mandateView } from '../acquiring/customers.service.js';
import { assertCanTakePayments, assertChargeable, CheckoutSessionsService } from '../acquiring/sessions.service.js';
import { CheckoutSettingsService } from '../acquiring/settings.service.js';
import { SandboxClock } from '../acquiring/sandbox-clock.js';
import { brand } from '../acquiring/links.service.js';
import { minimumCharge } from '../acquiring/pricing.js';
import { recordMerchantEvent } from '../acquiring/events.js';
import { checkMetadata, isUuid, keysetOrder, keysetPage, keysetWhere, major, parseAmount, where } from '../acquiring/common.js';
import {
  boundary,
  DEFAULT_RETRY_DAYS,
  grossFor,
  INCOMPLETE_TTL_MS,
  monthlyEquivalentMinor,
  nextBoundaryAfter,
  parseRetryDays,
  prorate,
  renewalCharge,
  sameCadence,
  trialNoticeAt,
  type BillingClock,
  type Cadence,
} from './billing.js';
import { activity, day, manageUrl, recordCycleFailure, subscriptionEventData } from './apply-outcome.js';
import {
  activityView,
  cycleView,
  isRunning,
  planView,
  RUNNING,
  subscriptionView,
  type CycleRow,
  type PlanRow,
  type SubscriptionRow,
} from './views.js';

export type SubscriptionActor = { kind: 'user' | 'api_key'; id: string };
export interface Payer {
  userId: string;
  stepUp: boolean;
}

/** How long the billing job holds a subscription while it charges it — long enough for a slow network, short enough that a crash is noticed. */
const LEASE_MS = 2 * 60_000;
/** Rows the billing job takes per pass, oldest due first. */
const BATCH = 100;

export interface PlanInput {
  name?: unknown;
  description?: unknown;
  asset?: unknown;
  amount?: unknown;
  interval?: unknown;
  intervalCount?: unknown;
  trialDays?: unknown;
  proration?: unknown;
  active?: unknown;
  metadata?: unknown;
}

export interface SubscriptionInput {
  customerId?: unknown;
  customer?: { email?: unknown; name?: unknown; tag?: unknown } | null;
  planId?: unknown;
  quantity?: unknown;
  trialDays?: unknown;
  mandateId?: unknown;
  description?: unknown;
  metadata?: unknown;
}

export interface ChangeInput {
  planId?: unknown;
  quantity?: unknown;
  effective?: unknown;
}

export interface MethodInput {
  method?: unknown;
  cardId?: unknown;
}

function bad(field: string, message: string, issue = 'malformed'): never {
  throw new DomainError(ErrorCode.VALIDATION_ERROR, message, [{ field, issue }]);
}

function conflict(issue: string, message: string): never {
  throw new DomainError(ErrorCode.CONFLICT, message, [{ issue }]);
}

function optionalText(raw: unknown, field: string, max: number): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.trim().length > max) return bad(field, `${field} must be at most ${max} characters`);
  return raw.trim() || null;
}

function wholeNumber(raw: unknown, field: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) return bad(field, `${field} must be a whole number from ${min} to ${max}`);
  return raw;
}

const INTERVAL_COUNT_MAX: Record<PlanInterval, number> = { day: 365, week: 52, month: 12, year: 1 };

/**
 * Subscriptions (P06 §subscriptions, screens #19–#22): plans, the subscriptions
 * on them, trials, plan changes with proration, cancellation, the billing job
 * and its dunning — and the customer's side: a hosted page to start one, and
 * the subscriptions a FinFusion user can see and manage.
 *
 * ## Money
 *
 * Every charge is a merchant-initiated payment on the customer's saved method
 * (`AcquiringService.chargeMandate`), tied to the bill it pays. What happens to
 * the subscription when it succeeds or fails is decided inside that payment's
 * own transaction (`apply-outcome.ts`) — so a charge whose outcome is only known
 * later, from the reconciliation job, still lands on the right period.
 *
 * Access is checked by the controllers; everything here is scoped by merchant
 * **and mode**, so an id from another business or the other mode is a 404.
 */
@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);
  private readonly env = loadMerchantEnv();
  private readonly key = keyFromHex(loadMerchantEnv().MERCHANT_SECRET_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly customersSvc: CustomersService,
    private readonly sessions: CheckoutSessionsService,
    private readonly settings: CheckoutSettingsService,
    private readonly clock: SandboxClock,
    private readonly acquiring: AcquiringService,
    private readonly card: CardClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  get billingClock(): BillingClock {
    return { dayMs: this.clock.dayLengthSeconds * 1000, accelerated: this.clock.accelerated };
  }

  // ===================================================================================
  // Plans
  // ===================================================================================

  async listPlans(merchantId: string, mode: KeyMode, q: { active?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const active = q.active === 'true' ? true : q.active === 'false' ? false : undefined;
    const rows = await this.db
      .select()
      .from(plans)
      .where(
        where(
          eq(plans.merchantId, merchantId),
          eq(plans.mode, mode),
          active === undefined ? undefined : eq(plans.active, active),
          keysetWhere(plans.createdAt, plans.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(plans.createdAt, plans.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const counts = await this.subscriberCounts(page.data.map((p) => p.id));
    const scales = await this.scales(page.data.map((p) => p.asset));
    return { data: page.data.map((p) => planView(p, scales.get(p.asset)!, counts.get(p.id) ?? 0)), meta: page.meta };
  }

  async getPlan(merchantId: string, mode: KeyMode, id: string) {
    const plan = await this.planRow(merchantId, mode, id);
    const counts = await this.subscriberCounts([plan.id]);
    return planView(plan, await this.money.assetScale(plan.asset), counts.get(plan.id) ?? 0);
  }

  async createPlan(merchant: MerchantRow, mode: KeyMode, actor: SubscriptionActor, input: PlanInput) {
    const name = this.planName(input.name);
    const asset = await this.asset(input.asset ?? merchant.defaultAsset);
    const scale = await this.money.assetScale(asset);
    const amountMinor = this.planAmount(input.amount, scale, asset);
    const { interval, intervalCount } = this.cadence(input.interval, input.intervalCount);
    const [plan] = await this.db.transaction(async (tx) => {
      const created = await tx
        .insert(plans)
        .values({
          merchantId: merchant.id,
          mode,
          name,
          description: optionalText(input.description, 'description', 500) ?? null,
          asset,
          amountMinor: amountMinor.toString(),
          interval,
          intervalCount,
          trialDays: wholeNumber(input.trialDays, 'trialDays', 0, 365) ?? 0,
          proration: this.proration(input.proration) ?? 'prorate',
          active: input.active === false ? false : true,
          metadata: checkMetadata(input.metadata),
          createdByKind: actor.kind,
          createdBy: actor.id,
        })
        .returning();
      await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'plan.created', objectId: created[0].id, data: planView(created[0], scale) });
      return created;
    });
    return planView(plan, scale, 0);
  }

  /**
   * Name, description, trial, proration rule and archiving are always
   * editable. The price and the billing period are fixed once anyone has
   * subscribed: a subscriber agreed to an amount, and changing it under them is
   * what a new plan (and moving them to it) is for.
   */
  async updatePlan(merchant: MerchantRow, mode: KeyMode, id: string, input: PlanInput) {
    const plan = await this.planRow(merchant.id, mode, id);
    const patch: Partial<typeof plans.$inferInsert> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = this.planName(input.name);
    const description = optionalText(input.description, 'description', 500);
    if (description !== undefined) patch.description = description;
    const trialDays = wholeNumber(input.trialDays, 'trialDays', 0, 365);
    if (trialDays !== undefined) patch.trialDays = trialDays;
    const proration = this.proration(input.proration);
    if (proration) patch.proration = proration;
    if (input.active !== undefined) {
      if (typeof input.active !== 'boolean') bad('active', 'active must be true or false');
      patch.active = input.active;
    }
    if (input.metadata !== undefined) patch.metadata = checkMetadata(input.metadata);

    const priced = input.amount !== undefined || input.asset !== undefined || input.interval !== undefined || input.intervalCount !== undefined;
    if (priced) {
      const [used] = await this.db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(or(eq(subscriptions.planId, plan.id), eq(subscriptions.pendingPlanId, plan.id)))
        .limit(1);
      if (used) {
        conflict('plan_in_use', 'Someone has subscribed to this plan, so its price and billing period are fixed. Create a new plan and move subscribers to it.');
      }
      const asset = input.asset !== undefined ? await this.asset(input.asset) : plan.asset;
      const scale = await this.money.assetScale(asset);
      if (asset !== plan.asset && input.amount === undefined) bad('amount', 'Changing the currency needs the price again, in the new currency', 'amount_required');
      patch.asset = asset;
      if (input.amount !== undefined) patch.amountMinor = this.planAmount(input.amount, scale, asset).toString();
      const cadence = this.cadence(input.interval ?? plan.interval, input.intervalCount ?? (input.interval !== undefined ? undefined : plan.intervalCount));
      patch.interval = cadence.interval;
      patch.intervalCount = cadence.intervalCount;
    }

    const updated = await this.db.transaction(async (tx) => {
      const [row] = await tx.update(plans).set(patch).where(eq(plans.id, plan.id)).returning();
      await recordMerchantEvent(tx, {
        merchantId: merchant.id,
        mode,
        type: 'plan.updated',
        objectId: row.id,
        data: planView(row, await this.money.assetScale(row.asset)),
      });
      return row;
    });
    const counts = await this.subscriberCounts([updated.id]);
    return planView(updated, await this.money.assetScale(updated.asset), counts.get(updated.id) ?? 0);
  }

  // ===================================================================================
  // Dunning settings
  // ===================================================================================

  async getSettings(merchantId: string) {
    const [row] = await this.db.select().from(subscriptionSettings).where(eq(subscriptionSettings.merchantId, merchantId));
    return this.settingsView(row?.retryDays ?? [...DEFAULT_RETRY_DAYS], row?.updatedAt ?? null);
  }

  async updateSettings(merchant: MerchantRow, actor: SubscriptionActor, input: { retryDays?: unknown }) {
    const retryDays = parseRetryDays(input.retryDays);
    const now = new Date();
    const [row] = await this.db
      .insert(subscriptionSettings)
      .values({ merchantId: merchant.id, retryDays, updatedBy: actor.kind === 'user' ? actor.id : null, updatedAt: now })
      .onConflictDoUpdate({ target: subscriptionSettings.merchantId, set: { retryDays, updatedBy: actor.kind === 'user' ? actor.id : null, updatedAt: now } })
      .returning();
    return this.settingsView(row.retryDays, row.updatedAt);
  }

  private settingsView(retryDays: number[], updatedAt: Date | null) {
    return {
      retryDays,
      /** After the last retry fails the subscription ends — the one final action. */
      finalAction: 'cancel' as const,
      /** A "day" in the schedule, in seconds: 86 400 in production, less in the sandbox (ADR-014 §6). */
      dayLengthSeconds: this.clock.dayLengthSeconds,
      updatedAt: updatedAt?.toISOString() ?? null,
    };
  }

  // ===================================================================================
  // Reading subscriptions
  // ===================================================================================

  async list(
    merchantId: string,
    mode: KeyMode,
    q: { status?: string; planId?: string; customerId?: string; search?: string; limit?: string; cursor?: string },
  ) {
    const limit = parseLimit(q.limit);
    let status: SubscriptionStatus | undefined;
    if (q.status) {
      if (!(SUBSCRIPTION_STATUSES as readonly string[]).includes(q.status)) {
        bad('status', `status must be one of ${SUBSCRIPTION_STATUSES.join(', ')}`);
      }
      status = q.status as SubscriptionStatus;
    }
    const search = q.search?.trim().slice(0, 80);
    const rows = await this.db
      .select({ sub: subscriptions, customer: customers, plan: plans })
      .from(subscriptions)
      .innerJoin(customers, eq(customers.id, subscriptions.customerId))
      .innerJoin(plans, eq(plans.id, subscriptions.planId))
      .where(
        where(
          eq(subscriptions.merchantId, merchantId),
          eq(subscriptions.mode, mode),
          status ? eq(subscriptions.status, status) : undefined,
          q.planId && isUuid(q.planId) ? eq(subscriptions.planId, q.planId) : undefined,
          q.customerId && isUuid(q.customerId) ? eq(subscriptions.customerId, q.customerId) : undefined,
          search
            ? or(ilike(customers.name, `%${escapeLike(search)}%`), ilike(customers.email, `%${escapeLike(search)}%`), ilike(plans.name, `%${escapeLike(search)}%`))
            : undefined,
          keysetWhere(subscriptions.createdAt, subscriptions.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(subscriptions.createdAt, subscriptions.id))
      .limit(limit + 1);
    const page = keysetPage(
      rows.map((r) => ({ ...r, id: r.sub.id, createdAt: r.sub.createdAt })),
      limit,
    );
    const open = await this.openCycles(page.data.map((r) => r.sub.id));
    const pending = await this.plansById(page.data.map((r) => r.sub.pendingPlanId).filter((x): x is string => !!x));
    const scales = await this.scales(page.data.map((r) => r.plan.asset));
    return {
      data: page.data.map((r) =>
        subscriptionView(r.sub, r.plan, r.customer, scales.get(r.plan.asset)!, this.ctx(scales.get(r.plan.asset)!, open.get(r.sub.id), r.sub.pendingPlanId ? pending.get(r.sub.pendingPlanId) : null)),
      ),
      meta: page.meta,
    };
  }

  /** One subscription, with its bills and its timeline. */
  async get(merchantId: string, mode: KeyMode, id: string) {
    return this.detail(await this.subRow(merchantId, mode, id));
  }

  /**
   * The numbers at the top of the subscriptions screen, per currency: monthly
   * recurring revenue (active and past-due subscriptions, each period's price
   * as a monthly figure), how many are in each state, what is at risk in
   * dunning, and the last 30 days' starts and ends.
   */
  async summary(merchantId: string, mode: KeyMode) {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const groups = (await this.db.execute(sql`
      SELECT p.asset, s.status, p.interval, p.interval_count,
        count(*)::int AS n,
        coalesce(sum(p.amount_minor * s.quantity), 0)::text AS gross_minor
      FROM ${subscriptions} s JOIN ${plans} p ON p.id = s.plan_id
      WHERE s.merchant_id = ${merchantId} AND s.mode = ${mode}
        AND s.status IN ('trialing', 'active', 'past_due')
      GROUP BY p.asset, s.status, p.interval, p.interval_count
    `)) as unknown as Array<{ asset: string; status: string; interval: PlanInterval; interval_count: number; n: number; gross_minor: string }>;
    const atRisk = (await this.db.execute(sql`
      SELECT c.asset, count(*)::int AS n, coalesce(sum(c.due_minor), 0)::text AS due_minor
      FROM ${subscriptionCycles} c
      WHERE c.merchant_id = ${merchantId} AND c.mode = ${mode} AND c.status = 'open' AND c.attempts > 0
      GROUP BY c.asset
    `)) as unknown as Array<{ asset: string; n: number; due_minor: string }>;
    const churn = (await this.db.execute(sql`
      SELECT p.asset,
        count(*) FILTER (WHERE s.started_at >= ${since.toISOString()}::timestamptz)::int AS started,
        count(*) FILTER (WHERE s.status = 'canceled' AND s.ended_at >= ${since.toISOString()}::timestamptz)::int AS ended,
        count(*) FILTER (WHERE s.status = 'canceled' AND s.ended_reason = 'dunning' AND s.ended_at >= ${since.toISOString()}::timestamptz)::int AS ended_unpaid
      FROM ${subscriptions} s JOIN ${plans} p ON p.id = s.plan_id
      WHERE s.merchant_id = ${merchantId} AND s.mode = ${mode}
      GROUP BY p.asset
    `)) as unknown as Array<{ asset: string; started: number; ended: number; ended_unpaid: number }>;
    const counts = (await this.db.execute(sql`
      SELECT status, count(*)::int AS n FROM ${subscriptions}
      WHERE merchant_id = ${merchantId} AND mode = ${mode} GROUP BY status
    `)) as unknown as Array<{ status: string; n: number }>;

    const assets = [...new Set([...groups.map((g) => g.asset), ...atRisk.map((r) => r.asset), ...churn.map((c) => c.asset)])];
    const scales = await this.scales(assets);
    return {
      counts: Object.fromEntries(SUBSCRIPTION_STATUSES.map((s) => [s, counts.find((c) => c.status === s)?.n ?? 0])),
      data: assets.map((asset) => {
        const scale = scales.get(asset)!;
        const mine = groups.filter((g) => g.asset === asset);
        const mrr = mine
          .filter((g) => g.status !== 'trialing')
          .reduce((sum, g) => sum + monthlyEquivalentMinor(BigInt(g.gross_minor), { interval: g.interval, intervalCount: g.interval_count }), 0n);
        const n = (status: string) => mine.filter((g) => g.status === status).reduce((sum, g) => sum + g.n, 0);
        const risk = atRisk.find((r) => r.asset === asset);
        const c = churn.find((r) => r.asset === asset);
        return {
          asset,
          mrr: major(mrr, scale)!,
          active: n('active'),
          trialing: n('trialing'),
          pastDue: n('past_due'),
          atRisk: { count: risk?.n ?? 0, amount: major(risk?.due_minor ?? '0', scale)! },
          last30Days: { started: c?.started ?? 0, ended: c?.ended ?? 0, endedUnpaid: c?.ended_unpaid ?? 0 },
        };
      }),
    };
  }

  /**
   * The dunning screen (#22): the schedule, every subscription being chased
   * and where it stands, and how the last 30 days went — recovered after a
   * failure, or lost to it.
   */
  async dunning(merchantId: string, mode: KeyMode) {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const settings = await this.getSettings(merchantId);
    const chased = await this.list(merchantId, mode, { status: 'past_due', limit: '100' });
    const outcomes = (await this.db.execute(sql`
      SELECT asset,
        count(*) FILTER (WHERE status = 'paid' AND attempts > 0)::int AS recovered,
        coalesce(sum(due_minor) FILTER (WHERE status = 'paid' AND attempts > 0), 0)::text AS recovered_minor,
        count(*) FILTER (WHERE status = 'uncollectible')::int AS lost,
        coalesce(sum(due_minor) FILTER (WHERE status = 'uncollectible'), 0)::text AS lost_minor
      FROM ${subscriptionCycles}
      WHERE merchant_id = ${merchantId} AND mode = ${mode} AND closed_at >= ${since.toISOString()}::timestamptz
      GROUP BY asset
    `)) as unknown as Array<{ asset: string; recovered: number; recovered_minor: string; lost: number; lost_minor: string }>;
    const scales = await this.scales(outcomes.map((o) => o.asset));
    return {
      schedule: settings,
      last30Days: outcomes.map((o) => ({
        asset: o.asset,
        recovered: { count: o.recovered, amount: major(o.recovered_minor, scales.get(o.asset)!)! },
        lost: { count: o.lost, amount: major(o.lost_minor, scales.get(o.asset)!)! },
      })),
      data: chased.data,
      meta: chased.meta,
    };
  }

  // ===================================================================================
  // Creating and starting
  // ===================================================================================

  /**
   * A subscription for a customer on a plan.
   *
   * With a `mandateId` — a method the customer already saved with this
   * business — it starts at once: its trial, or its first period charged now.
   * Without one it waits, `incomplete`, for the customer to start it on the
   * hosted page (`url`), and lapses after a day if they do not.
   */
  async create(merchant: MerchantRow, mode: KeyMode, actor: SubscriptionActor, input: SubscriptionInput) {
    assertCanTakePayments(merchant, mode);
    if (!isUuid(input.planId)) bad('planId', 'planId is required', 'required');
    const plan = await this.planRow(merchant.id, mode, input.planId);
    if (!plan.active) conflict('plan_archived', 'This plan is archived. Restore it, or choose another plan.');
    const quantity = wholeNumber(input.quantity, 'quantity', 1, 1000) ?? 1;
    const trialDays = wholeNumber(input.trialDays, 'trialDays', 0, 365) ?? plan.trialDays;
    const customer = await this.customersSvc.resolve(merchant.id, mode, input, 'subscription');
    let mandate: typeof paymentMandates.$inferSelect | null = null;
    if (input.mandateId !== undefined && input.mandateId !== null) {
      if (!isUuid(input.mandateId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Saved payment method not found');
      mandate = await this.customersSvc.mandate(merchant.id, mode, input.mandateId);
      if (mandate.status !== 'active') conflict('mandate_revoked', 'This saved payment method was revoked and cannot be charged.');
      if (mandate.customerId !== customer.id) conflict('mandate_customer_mismatch', 'That saved payment method belongs to a different customer.');
    }
    const now = new Date();

    const sub = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(subscriptions)
        .values({
          merchantId: merchant.id,
          mode,
          customerId: customer.id,
          userId: customer.userId,
          planId: plan.id,
          quantity,
          trialDays,
          status: 'incomplete',
          publicToken: randomBase62(24),
          incompleteExpiresAt: new Date(now.getTime() + INCOMPLETE_TTL_MS),
          description: optionalText(input.description, 'description', 200) ?? null,
          metadata: checkMetadata(input.metadata),
          createdByKind: actor.kind,
          createdBy: actor.id,
        })
        .returning();
      await activity(tx, row.id, 'created', actor.kind, { planId: plan.id, quantity, trialDays }, actor.id);
      await recordMerchantEvent(tx, {
        merchantId: merchant.id,
        mode,
        type: 'subscription.created',
        objectId: row.id,
        data: subscriptionEventData(row, plan, await this.money.assetScale(plan.asset)),
      });
      return row;
    });

    if (mandate) {
      if (trialDays > 0) {
        await this.db.transaction(async (tx) => this.startTrial(tx, sub, plan, mandate.id, mandate.userId, now, actor.kind, actor.id));
      } else {
        await this.startPaid(merchant, sub, plan, mandate.id, mandate.userId);
      }
    }
    return this.get(merchant.id, mode, sub.id);
  }

  /** A free trial begins: the method is on file, nothing is charged until it ends. */
  private async startTrial(
    tx: Executor,
    sub: SubscriptionRow,
    plan: PlanRow,
    mandateId: string,
    userId: string | null,
    now: Date,
    actorKind: 'user' | 'api_key' | 'customer',
    actorId: string | null,
  ): Promise<SubscriptionRow> {
    const trialEnd = this.clock.addDays(now, sub.trialDays);
    const [row] = await tx
      .update(subscriptions)
      .set({
        status: 'trialing',
        mandateId,
        userId: sub.userId ?? userId,
        trialStart: now,
        trialEnd,
        trialNoticeAt: trialNoticeAt(now, trialEnd, this.billingClock.dayMs),
        currentPeriodStart: now,
        currentPeriodEnd: trialEnd,
        nextBillingAt: trialEnd,
        startedAt: now,
        updatedAt: now,
      })
      .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.status, 'incomplete')))
      .returning();
    if (!row) conflict('not_startable', 'This subscription has already started, or can no longer be started.');
    await activity(tx, sub.id, 'trial_started', actorKind, { trialEnd: trialEnd.toISOString(), mandateId }, actorId);
    await recordMerchantEvent(tx, {
      merchantId: sub.merchantId,
      mode: sub.mode,
      type: 'subscription.activated',
      objectId: sub.id,
      data: subscriptionEventData(row, plan, await this.money.assetScale(plan.asset)),
    });
    return row;
  }

  /** The first period, charged now on a method already saved (the server-API path). */
  private async startPaid(merchant: MerchantRow, sub: SubscriptionRow, plan: PlanRow, mandateId: string, userId: string | null) {
    const now = new Date();
    const gross = grossFor(BigInt(plan.amountMinor), sub.quantity);
    const cycle = await this.db.transaction(async (tx) => {
      await tx
        .update(subscriptions)
        .set({ mandateId, userId: sub.userId ?? userId, updatedAt: now })
        .where(eq(subscriptions.id, sub.id));
      const [c] = await tx
        .insert(subscriptionCycles)
        .values({
          subscriptionId: sub.id,
          merchantId: sub.merchantId,
          mode: sub.mode,
          kind: 'cycle',
          number: 1,
          planId: plan.id,
          quantity: sub.quantity,
          asset: plan.asset,
          periodStart: now,
          periodEnd: boundary(now, plan, 1, this.billingClock),
          amountMinor: gross.toString(),
          balanceAppliedMinor: '0',
          dueMinor: gross.toString(),
        })
        .returning();
      return c;
    });
    const [fresh] = await this.db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
    await this.chargeCycle(merchant, fresh, plan, cycle);
  }

  // ===================================================================================
  // The customer's side: the hosted page
  // ===================================================================================

  /** What the person holding the link sees: the offer, its terms, and where it stands. */
  async publicView(token: string) {
    const { sub: found, merchant } = await this.byToken(token);
    const sub = await this.expireIfDue(found);
    const plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);
    const [settings, [customer], open] = await Promise.all([
      this.settings.get(merchant.id),
      this.db.select().from(customers).where(eq(customers.id, sub.customerId)),
      this.openCycle(sub.id),
    ]);
    const pending = sub.pendingPlanId ? await this.planById(sub.pendingPlanId) : null;
    const view = subscriptionView(sub, plan, null, scale, this.ctx(scale, open, pending));
    const action: 'start_trial' | 'subscribe' | 'pay' | null =
      sub.status === 'incomplete' ? (sub.trialDays > 0 ? 'start_trial' : 'subscribe') : sub.status === 'past_due' && open ? 'pay' : null;
    return {
      id: sub.id,
      mode: sub.mode,
      status: sub.status,
      merchant: brand(merchant, settings),
      customerName: customer?.name ?? null,
      plan: { name: plan.name, description: plan.description, interval: plan.interval, intervalCount: plan.intervalCount, amount: view.plan.amount },
      quantity: sub.quantity,
      asset: plan.asset,
      amount: view.amount,
      trialDays: sub.trialDays,
      trialEnd: view.trialEnd,
      currentPeriodStart: view.currentPeriodStart,
      currentPeriodEnd: view.currentPeriodEnd,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      endedAt: view.endedAt,
      endedReason: sub.endedReason,
      upcoming: view.upcoming,
      dunning: view.dunning,
      /** What the page should offer: start a trial, subscribe and pay, pay what is overdue — or nothing. */
      action,
      /** Whether a FinFusion account is already the subscriber (so only they can act). */
      subscriberLinked: sub.userId !== null,
      allowedMethods: settings.defaultMethods,
      incompleteExpiresAt: view.incompleteExpiresAt,
      dayLengthSeconds: this.clock.dayLengthSeconds,
    };
  }

  /**
   * Opens a checkout for what the subscription needs paid now — the first
   * period of one without a trial, or what a past-due one owes. The method the
   * customer pays with is saved and becomes the subscription's.
   */
  async openCheckout(token: string) {
    const { sub: found, merchant } = await this.byToken(token);
    const sub = await this.expireIfDue(found);
    const plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);
    let amountMinor: bigint;
    let description: string;
    if (sub.status === 'incomplete') {
      if (sub.trialDays > 0) conflict('trial_needs_setup', 'This subscription starts with a free trial — nothing is charged today. Start the trial instead.');
      amountMinor = grossFor(BigInt(plan.amountMinor), sub.quantity);
      description = `${plan.name} — first period`;
    } else if (sub.status === 'past_due') {
      const open = await this.openCycle(sub.id);
      if (!open) conflict('nothing_due', 'Nothing is owed on this subscription right now.');
      amountMinor = BigInt(open.dueMinor);
      description = `${plan.name} — overdue payment`;
    } else {
      conflict(
        sub.status === 'canceled' || sub.status === 'incomplete_expired' ? 'subscription_ended' : 'nothing_due',
        sub.status === 'canceled' || sub.status === 'incomplete_expired' ? 'This subscription has ended.' : 'Nothing is owed on this subscription right now.',
      );
    }
    const back = manageUrl(sub.publicToken);
    const session = await this.sessions.create(
      merchant,
      sub.mode,
      {
        amount: major(amountMinor, scale)!,
        asset: plan.asset,
        description: description.slice(0, 200),
        orderReference: `SUB-${sub.id.slice(0, 8).toUpperCase()}`,
        customerId: sub.customerId,
        savePaymentMethod: true,
        successUrl: back,
        cancelUrl: back,
      },
      { source: 'subscription', sourceRef: sub.id, createdBy: { kind: 'public', id: null }, defaultTtlMinutes: 60, ownReturn: true },
    );
    return { id: session.id, url: session.url, amount: session.amount, asset: plan.asset };
  }

  /**
   * Starts a free trial: the customer keeps a method on file — signed in,
   * under a fresh step-up — and nothing is charged until the trial ends. In
   * test mode, a chosen outcome and no sign-in, like a test checkout.
   */
  async startTrialFromPage(token: string, who: { payer: Payer } | { test: true; outcome?: unknown }, input: MethodInput) {
    const { sub: found, merchant } = await this.byToken(token);
    const sub = await this.expireIfDue(found);
    if ('test' in who && sub.mode !== 'test') bad('mode', 'This is a live subscription — sign in to FinFusion to start it.', 'live_session');
    if ('payer' in who && sub.mode !== 'live') bad('mode', 'This is a test subscription — start it with a test outcome instead.', 'test_session');
    if (sub.status !== 'incomplete') conflict('not_startable', 'This subscription has already started, or can no longer be started.');
    if (sub.trialDays === 0) conflict('no_trial', 'This subscription has no free trial — subscribe and pay instead.');
    assertCanTakePayments(merchant, sub.mode);
    const plan = await this.planById(sub.planId);
    const payer = 'payer' in who ? this.payerFor(sub, who.payer) : null;
    const now = new Date();
    const mandate = await this.setupMandate(merchant, sub, plan, payer, input, 'test' in who ? who.outcome : undefined);
    await this.db.transaction(async (tx) => {
      const [m] = await tx.insert(paymentMandates).values(mandate).returning();
      await recordMerchantEvent(tx, { merchantId: merchant.id, mode: sub.mode, type: 'mandate.created', objectId: m.id, data: mandateView(m) });
      await this.startTrial(tx, sub, plan, m.id, payer?.userId ?? null, now, 'customer', null);
    });
    return this.publicView(token);
  }

  // ===================================================================================
  // The customer's side: their subscriptions, signed in
  // ===================================================================================

  /** Every live subscription the signed-in user pays, any business. */
  async mine(userId: string) {
    const rows = await this.db
      .select({ sub: subscriptions, plan: plans, merchantName: merchants.displayName })
      .from(subscriptions)
      .innerJoin(plans, eq(plans.id, subscriptions.planId))
      .innerJoin(merchants, eq(merchants.id, subscriptions.merchantId))
      .where(and(eq(subscriptions.userId, userId), eq(subscriptions.mode, 'live')))
      .orderBy(desc(subscriptions.createdAt))
      .limit(201);
    const open = await this.openCycles(rows.map((r) => r.sub.id));
    const pending = await this.plansById(rows.map((r) => r.sub.pendingPlanId).filter((x): x is string => !!x));
    const scales = await this.scales(rows.map((r) => r.plan.asset));
    return rows.map((r) => ({
      ...subscriptionView(r.sub, r.plan, null, scales.get(r.plan.asset)!, this.ctx(scales.get(r.plan.asset)!, open.get(r.sub.id), r.sub.pendingPlanId ? pending.get(r.sub.pendingPlanId) : null)),
      merchant: { id: r.sub.merchantId, name: r.merchantName },
    }));
  }

  async mineOne(userId: string, id: string) {
    const sub = await this.mineRow(userId, id);
    const [merchant] = await this.db.select().from(merchants).where(eq(merchants.id, sub.merchantId));
    return { ...(await this.detail(sub)), merchant: { id: merchant.id, name: merchant.displayName } };
  }

  /**
   * The customer cancels. A running subscription ends when the period they
   * have paid for does (a trial, when the trial does, without a charge); one
   * that is past due ends now — there is no paid period left to wait for.
   */
  async cancelMine(userId: string, id: string, reason?: unknown) {
    const sub = await this.mineRow(userId, id);
    const merchant = await this.merchantRow(sub.merchantId);
    await this.cancel(merchant, sub.mode, { kind: 'customer', id: userId }, sub.id, { atPeriodEnd: sub.status !== 'past_due', reason });
    return this.mineOne(userId, id);
  }

  async resumeMine(userId: string, id: string) {
    const sub = await this.mineRow(userId, id);
    const merchant = await this.merchantRow(sub.merchantId);
    await this.resume(merchant, sub.mode, { kind: 'customer', id: userId }, sub.id);
    return this.mineOne(userId, id);
  }

  /**
   * A new method for a running subscription, granted like a trial's — signed
   * in, stepped up, a card verified on the network. If the subscription is past
   * due, the overdue bill is retried on the new method at once.
   */
  async updateMethodMine(payer: Payer, id: string, input: MethodInput) {
    const sub = await this.mineRow(payer.userId, id);
    if (!isRunning(sub)) conflict('subscription_ended', 'This subscription is not running, so it has no method to change.');
    const merchant = await this.merchantRow(sub.merchantId);
    const plan = await this.planById(sub.planId);
    const mandate = await this.setupMandate(merchant, sub, plan, payer, input, undefined);
    const now = new Date();
    await this.db.transaction(async (tx) => {
      const [m] = await tx.insert(paymentMandates).values(mandate).returning();
      await recordMerchantEvent(tx, { merchantId: merchant.id, mode: sub.mode, type: 'mandate.created', objectId: m.id, data: mandateView(m) });
      const [after] = await tx.update(subscriptions).set({ mandateId: m.id, updatedAt: now }).where(eq(subscriptions.id, sub.id)).returning();
      await activity(tx, sub.id, 'payment_method_updated', 'customer', { mandateId: m.id, method: m.method }, payer.userId);
      await recordMerchantEvent(tx, {
        merchantId: merchant.id,
        mode: sub.mode,
        type: 'subscription.updated',
        objectId: sub.id,
        data: subscriptionEventData(after, plan, await this.money.assetScale(plan.asset)),
      });
    });
    if (sub.status === 'past_due') {
      const open = await this.openCycle(sub.id);
      const [fresh] = await this.db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
      if (open) await this.chargeCycle(merchant, fresh, plan, open);
    }
    return this.mineOne(payer.userId, id);
  }

  // ===================================================================================
  // Changing a subscription
  // ===================================================================================

  /**
   * A new plan or quantity.
   *
   * - **During a trial**, or before the subscription has started, it switches
   *   at once — nothing has been charged, so there is nothing to prorate.
   * - **Otherwise**, `effective: 'now'` prorates (`billing.ts`): the unused part
   *   of the old plan is credited, the rest of the period on the new one is
   *   charged, and the switch happens when that charge succeeds — or at once,
   *   when the difference is credit or too small to charge on its own. A change
   *   of billing period starts a new one now. `effective: 'period_end'` waits
   *   for the renewal. The default is the new plan's proration rule.
   * - **A past-due subscription** cannot change until what it owes is paid.
   */
  async change(merchant: MerchantRow, mode: KeyMode, actor: SubscriptionActor, id: string, input: ChangeInput) {
    const sub = await this.subRow(merchant.id, mode, id);
    if (sub.status === 'past_due') conflict('past_due', 'This subscription has a payment overdue. It can change once that is paid.');
    if (sub.status === 'canceled' || sub.status === 'incomplete_expired') conflict('subscription_ended', 'This subscription has ended.');
    const current = await this.planById(sub.planId);
    let next = current;
    if (input.planId !== undefined && input.planId !== null) {
      if (!isUuid(input.planId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Plan not found');
      next = await this.planRow(merchant.id, mode, input.planId);
    }
    if (next.id !== current.id && !next.active) conflict('plan_archived', 'That plan is archived and cannot be switched to.');
    if (next.asset !== current.asset) conflict('currency_mismatch', `A subscription in ${current.asset} can only move to a plan in ${current.asset}.`);
    const quantity = wholeNumber(input.quantity, 'quantity', 1, 1000) ?? sub.quantity;
    if (next.id === current.id && quantity === sub.quantity) bad('planId', 'That is the plan and quantity it already has', 'no_change');
    let effective: 'now' | 'period_end' = next.proration === 'none' ? 'period_end' : 'now';
    if (input.effective !== undefined && input.effective !== null) {
      if (input.effective !== 'now' && input.effective !== 'period_end') bad('effective', 'effective must be now or period_end');
      effective = input.effective;
    }
    const scale = await this.money.assetScale(current.asset);
    const now = new Date();
    const actorKind = actor.kind;

    // Nothing charged yet: switch outright.
    if (sub.status === 'incomplete' || sub.status === 'trialing') {
      await this.db.transaction(async (tx) => {
        const [after] = await tx
          .update(subscriptions)
          .set({ planId: next.id, quantity, pendingPlanId: null, pendingQuantity: null, updatedAt: now })
          .where(eq(subscriptions.id, sub.id))
          .returning();
        await activity(tx, sub.id, 'plan_changed', actorKind, { from: current.id, to: next.id, quantity, prorated: false }, actor.id);
        await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'subscription.updated', objectId: sub.id, data: subscriptionEventData(after, next, scale) });
      });
      if (sub.status === 'incomplete') await this.expireOpenSessions(merchant, sub);
      return this.get(merchant.id, mode, sub.id);
    }

    if (effective === 'period_end') {
      await this.db.transaction(async (tx) => {
        const [after] = await tx
          .update(subscriptions)
          .set({ pendingPlanId: next.id, pendingQuantity: quantity, updatedAt: now })
          .where(eq(subscriptions.id, sub.id))
          .returning();
        await activity(tx, sub.id, 'change_scheduled', actorKind, { to: next.id, quantity, at: sub.currentPeriodEnd?.toISOString() ?? null }, actor.id);
        await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'subscription.updated', objectId: sub.id, data: subscriptionEventData(after, current, scale) });
      });
      return this.get(merchant.id, mode, sub.id);
    }

    const resets = !sameCadence(current, next);
    const p = prorate({
      oldGrossMinor: grossFor(BigInt(current.amountMinor), sub.quantity),
      newGrossMinor: grossFor(BigInt(next.amountMinor), quantity),
      periodStart: sub.currentPeriodStart!,
      periodEnd: sub.currentPeriodEnd!,
      now,
      balanceMinor: BigInt(sub.balanceMinor),
      resetsPeriod: resets,
      minimumMinor: minimumCharge(scale),
    });
    const periodEnd = resets ? boundary(now, next, 1, this.billingClock) : sub.currentPeriodEnd!;
    const numbers = { unused: major(p.unusedMinor, scale), newCharge: major(p.newChargeMinor, scale), net: major(p.netMinor, scale) };

    if (p.action !== 'charge') {
      await this.db.transaction(async (tx) => {
        const [after] = await tx
          .update(subscriptions)
          .set({
            planId: next.id,
            quantity,
            balanceMinor: p.balanceAfterMinor.toString(),
            pendingPlanId: null,
            pendingQuantity: null,
            ...(resets ? { currentPeriodStart: now, currentPeriodEnd: periodEnd, billingAnchor: now, cyclesPaid: sub.cyclesPaid + 1, nextBillingAt: periodEnd } : {}),
            updatedAt: now,
          })
          .where(eq(subscriptions.id, sub.id))
          .returning();
        await activity(tx, sub.id, 'plan_changed', actorKind, { from: current.id, to: next.id, quantity, prorated: true, ...numbers, balance: major(p.balanceAfterMinor, scale) }, actor.id);
        await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'subscription.updated', objectId: sub.id, data: subscriptionEventData(after, next, scale) });
      });
      return this.get(merchant.id, mode, sub.id);
    }

    // A difference worth charging: charge it, and switch when it succeeds.
    let cycle: CycleRow;
    try {
      [cycle] = await this.db
        .insert(subscriptionCycles)
        .values({
          subscriptionId: sub.id,
          merchantId: sub.merchantId,
          mode,
          kind: 'proration',
          planId: next.id,
          quantity,
          resetsPeriod: resets,
          asset: current.asset,
          periodStart: now,
          periodEnd,
          amountMinor: p.newChargeMinor.toString(),
          balanceAppliedMinor: (p.unusedMinor + BigInt(sub.balanceMinor)).toString(),
          dueMinor: p.netMinor.toString(),
        })
        .returning();
    } catch (e) {
      if ((e as { code?: string; cause?: { code?: string } }).code === '23505' || (e as { cause?: { code?: string } }).cause?.code === '23505') {
        conflict('charge_in_progress', 'A charge on this subscription is already in progress. Try again in a moment.');
      }
      throw e;
    }
    await activity(this.db, sub.id, 'change_requested', actorKind, { to: next.id, quantity, ...numbers }, actor.id);
    const payment = await this.chargeCycle(merchant, sub, next, cycle);
    if (payment?.status === 'failed') {
      throw new DomainError(
        ErrorCode.DECLINED,
        `The prorated charge of ${numbers.net} ${current.asset} could not be made: ${payment.failureMessage ?? 'declined'}. The plan was not changed.`,
        [{ issue: payment.failureCode ?? 'declined' }],
      );
    }
    return this.get(merchant.id, mode, sub.id);
  }

  async cancelPendingChange(merchant: MerchantRow, mode: KeyMode, actor: SubscriptionActor, id: string) {
    const sub = await this.subRow(merchant.id, mode, id);
    if (!sub.pendingPlanId) return this.detail(sub);
    const plan = await this.planById(sub.planId);
    await this.db.transaction(async (tx) => {
      const [after] = await tx
        .update(subscriptions)
        .set({ pendingPlanId: null, pendingQuantity: null, updatedAt: new Date() })
        .where(eq(subscriptions.id, sub.id))
        .returning();
      await activity(tx, sub.id, 'change_canceled', actor.kind, { to: sub.pendingPlanId }, actor.id);
      await recordMerchantEvent(tx, {
        merchantId: merchant.id,
        mode,
        type: 'subscription.updated',
        objectId: sub.id,
        data: subscriptionEventData(after, plan, await this.money.assetScale(plan.asset)),
      });
    });
    return this.get(merchant.id, mode, sub.id);
  }

  /**
   * Ends a subscription — now, or when the period already paid for ends. Now
   * is the business's default (the server API's `DELETE`, in effect): a bill
   * being chased is written off and an open checkout for it closed. Money
   * already taken is not refunded automatically; the payment can be refunded
   * like any other.
   */
  async cancel(
    merchant: MerchantRow,
    mode: KeyMode,
    actor: { kind: 'user' | 'api_key' | 'customer'; id: string },
    id: string,
    input: { atPeriodEnd?: unknown; reason?: unknown },
  ) {
    const sub = await this.subRow(merchant.id, mode, id);
    if (sub.status === 'canceled' || sub.status === 'incomplete_expired') return this.detail(sub);
    if (input.atPeriodEnd !== undefined && typeof input.atPeriodEnd !== 'boolean') bad('atPeriodEnd', 'atPeriodEnd must be true or false');
    const atPeriodEnd = input.atPeriodEnd === true;
    const reason = optionalText(input.reason, 'reason', 300) ?? null;
    const by = actor.kind === 'customer' ? 'customer' : 'merchant';
    const plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);
    const now = new Date();

    if (atPeriodEnd) {
      if (sub.status === 'incomplete') conflict('not_started', 'This subscription has not started — cancel it now instead.');
      if (sub.status === 'past_due') conflict('past_due', 'A past-due subscription can only be cancelled now.');
      if (sub.cancelAtPeriodEnd) return this.detail(sub);
      await this.db.transaction(async (tx) => {
        const [after] = await tx
          .update(subscriptions)
          .set({ cancelAtPeriodEnd: true, cancelRequestedBy: by, cancelReason: reason, canceledAt: now, pendingPlanId: null, pendingQuantity: null, updatedAt: now })
          .where(eq(subscriptions.id, sub.id))
          .returning();
        await activity(tx, sub.id, 'cancel_scheduled', actor.kind, { at: sub.currentPeriodEnd?.toISOString() ?? null, ...(reason ? { reason } : {}) }, actor.id);
        await recordMerchantEvent(tx, { merchantId: merchant.id, mode, type: 'subscription.updated', objectId: sub.id, data: subscriptionEventData(after, plan, scale) });
      });
      return this.get(merchant.id, mode, sub.id);
    }

    await this.db.transaction(async (tx) => {
      await this.endNow(tx, sub, plan, scale, by, reason, now, actor);
    });
    await this.expireOpenSessions(merchant, sub);
    return this.get(merchant.id, mode, sub.id);
  }

  /** Withdraws a scheduled cancellation while the period it was for is still running. */
  async resume(merchant: MerchantRow, mode: KeyMode, actor: { kind: 'user' | 'api_key' | 'customer'; id: string }, id: string) {
    const sub = await this.subRow(merchant.id, mode, id);
    if (!sub.cancelAtPeriodEnd) return this.detail(sub);
    if (!isRunning(sub)) conflict('subscription_ended', 'This subscription has already ended. Start a new one instead.');
    const plan = await this.planById(sub.planId);
    await this.db.transaction(async (tx) => {
      const [after] = await tx
        .update(subscriptions)
        .set({ cancelAtPeriodEnd: false, cancelRequestedBy: null, cancelReason: null, canceledAt: null, updatedAt: new Date() })
        .where(and(eq(subscriptions.id, sub.id), inArray(subscriptions.status, [...RUNNING])))
        .returning();
      if (!after) conflict('subscription_ended', 'This subscription has already ended.');
      await activity(tx, sub.id, 'resumed', actor.kind, {}, actor.id);
      await recordMerchantEvent(tx, {
        merchantId: merchant.id,
        mode,
        type: 'subscription.updated',
        objectId: sub.id,
        data: subscriptionEventData(after, plan, await this.money.assetScale(plan.asset)),
      });
    });
    return this.get(merchant.id, mode, sub.id);
  }

  /** The business tries an overdue bill again now. It counts as one of the schedule's attempts. */
  async retry(merchant: MerchantRow, mode: KeyMode, id: string) {
    const sub = await this.subRow(merchant.id, mode, id);
    if (sub.status !== 'past_due') conflict('nothing_due', 'Only a past-due subscription has a payment to retry.');
    const open = await this.openCycle(sub.id);
    if (!open) conflict('nothing_due', 'Nothing is owed on this subscription right now.');
    if (await this.inFlight(open.id)) conflict('charge_in_progress', 'A charge on this subscription is already in progress.');
    await this.chargeCycle(merchant, sub, await this.planById(sub.planId), open);
    return this.get(merchant.id, mode, sub.id);
  }

  /**
   * Test mode's clock: bring the next billing moment to now and run it, with a
   * chosen outcome — the end of the trial, the next renewal, or the next
   * retry. How an integration sees `subscription.payment_failed` without
   * waiting a month.
   */
  async testAdvance(merchant: MerchantRow, mode: KeyMode, id: string, input: { outcome?: unknown }) {
    if (mode !== 'test') bad('mode', 'Only a test-mode subscription can be advanced', 'test_only');
    const outcome: TestOutcome = TEST_OUTCOMES.includes(input.outcome as TestOutcome) ? (input.outcome as TestOutcome) : 'succeed';
    if (outcome === 'three_ds') bad('outcome', 'A renewal is never challenged — choose succeed or decline', 'malformed');
    const sub = await this.subRow(merchant.id, mode, id);
    if (!isRunning(sub)) conflict('not_running', 'Only a running subscription has a next billing moment.');
    const open = await this.openCycle(sub.id);
    if (open && (await this.inFlight(open.id))) conflict('charge_in_progress', 'A charge on this subscription is already in progress.');
    const now = new Date();
    // The next moment this subscription has something to do. Every time it
    // holds is moved back by the gap — its own clock runs forward, as if that
    // much time had passed for it alone — so the period after it is a whole
    // period from now, not what was left of the old one.
    const moment = open ? open.nextRetryAt : sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd;
    const ms = Math.max(0, (moment?.getTime() ?? now.getTime()) - now.getTime());
    if (ms > 0) {
      const by = sql`${ms}::float8 * interval '1 millisecond'`;
      await this.db.transaction(async (tx) => {
        await tx.execute(sql`
          UPDATE ${subscriptions} SET
            trial_start = trial_start - ${by}, trial_end = trial_end - ${by}, trial_notice_at = trial_notice_at - ${by},
            current_period_start = current_period_start - ${by}, current_period_end = current_period_end - ${by},
            billing_anchor = billing_anchor - ${by}, past_due_since = past_due_since - ${by}
          WHERE id = ${sub.id}`);
        await tx.execute(sql`
          UPDATE ${subscriptionCycles} SET
            period_start = period_start - ${by}, period_end = period_end - ${by},
            first_failed_at = first_failed_at - ${by}, next_retry_at = next_retry_at - ${by}
          WHERE subscription_id = ${sub.id} AND status = 'open'`);
      });
    }
    await this.db.update(subscriptions).set({ nextBillingAt: now }).where(eq(subscriptions.id, sub.id));
    await this.billOne(sub.id, now, { testOutcome: outcome });
    return this.get(merchant.id, mode, sub.id);
  }

  // ===================================================================================
  // The billing job
  // ===================================================================================

  /**
   * One pass of the clock: lapse subscriptions nobody started, give notice of
   * trials about to end, and bill whatever is due — trial ends, renewals,
   * retries, and cancellations scheduled for the end of a period. Each step is
   * conditional on the row it read, so the leader lock saves duplicate work;
   * it is not what stops a customer being charged twice.
   */
  async runBilling(now = new Date()): Promise<{ expired: number; notices: number; billed: number }> {
    let expired = 0;
    let notices = 0;
    let billed = 0;

    const stale = await this.db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.status, 'incomplete'), lte(subscriptions.incompleteExpiresAt, now)))
      .orderBy(asc(subscriptions.incompleteExpiresAt))
      .limit(BATCH);
    for (const s of stale) {
      if ((await this.expireIfDue(s, now)).status === 'incomplete_expired') expired++;
    }

    const trials = await this.db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.status, 'trialing'), isNull(subscriptions.trialNotifiedAt), lte(subscriptions.trialNoticeAt, now)))
      .orderBy(asc(subscriptions.trialNoticeAt))
      .limit(BATCH);
    for (const s of trials) {
      if (await this.trialNotice(s, now)) notices++;
    }

    const due = await this.db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(and(inArray(subscriptions.status, [...RUNNING]), lte(subscriptions.nextBillingAt, now)))
      .orderBy(asc(subscriptions.nextBillingAt))
      .limit(BATCH);
    for (const { id } of due) {
      try {
        if (await this.billOne(id, now)) billed++;
      } catch (e) {
        this.logger.warn(`billing ${id}: ${(e as Error).message}`);
      }
    }
    return { expired, notices, billed };
  }

  /**
   * Whatever is due on one subscription. Claims it first with a short lease
   * (`next_billing_at` pushed forward), so two callers — the job and a "test
   * advance", say — cannot both bill it; the payment's outcome then sets the
   * real next time.
   */
  async billOne(id: string, now = new Date(), opts: { testOutcome?: TestOutcome } = {}): Promise<boolean> {
    const [sub] = await this.db
      .update(subscriptions)
      .set({ nextBillingAt: new Date(now.getTime() + LEASE_MS) })
      .where(and(eq(subscriptions.id, id), inArray(subscriptions.status, [...RUNNING]), lte(subscriptions.nextBillingAt, now)))
      .returning();
    if (!sub) return false;
    const merchant = await this.merchantRow(sub.merchantId);
    let plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);

    // A suspended business (or one whose live payments were switched off) takes
    // no money: billing pauses and looks again in a day, and nobody's
    // subscription is run into the ground by a refusal that is not theirs.
    if (merchant.status !== 'active' || (sub.mode === 'live' && !merchant.liveEnabledAt)) {
      await this.db.update(subscriptions).set({ nextBillingAt: this.clock.addDays(now, 1) }).where(eq(subscriptions.id, sub.id));
      return false;
    }

    const open = await this.openCycle(sub.id);
    if (open) {
      // A bill being chased (a retry), or one opened by a pass that crashed before charging it.
      if (await this.inFlight(open.id)) return false;
      if (open.nextRetryAt && open.nextRetryAt > now) {
        await this.db.update(subscriptions).set({ nextBillingAt: open.nextRetryAt }).where(eq(subscriptions.id, sub.id));
        return false;
      }
      await this.chargeCycle(merchant, sub, plan, open, opts);
      return true;
    }

    const periodEnd = sub.status === 'trialing' ? sub.trialEnd! : sub.currentPeriodEnd!;
    if (sub.cancelAtPeriodEnd && periodEnd <= now) {
      await this.db.transaction(async (tx) => this.endNow(tx, sub, plan, scale, sub.cancelRequestedBy ?? 'merchant', sub.cancelReason, now, { kind: 'system', id: null }));
      return true;
    }
    if (sub.status === 'past_due') {
      // Past due with nothing open: the bill was settled some other way.
      await this.db.update(subscriptions).set({ status: 'active', pastDueSince: null, nextBillingAt: sub.currentPeriodEnd }).where(eq(subscriptions.id, sub.id));
      return false;
    }
    if (periodEnd > now) {
      await this.db.update(subscriptions).set({ nextBillingAt: periodEnd }).where(eq(subscriptions.id, sub.id));
      return false;
    }

    // A new period: the end of the trial, or a renewal — with any scheduled change applied first.
    let anchor = sub.billingAnchor ?? periodEnd;
    let quantity = sub.quantity;
    let changed = false;
    if (sub.pendingPlanId) {
      const next = await this.planById(sub.pendingPlanId);
      if (!sameCadence(plan, next)) anchor = periodEnd;
      plan = next;
      quantity = sub.pendingQuantity ?? sub.quantity;
      changed = true;
    }
    const cadence: Cadence = plan;
    const start = periodEnd;
    const end = sub.status === 'trialing' || anchor.getTime() === start.getTime() ? boundary(start, cadence, 1, this.billingClock) : nextBoundaryAfter(anchor, cadence, start, this.billingClock);
    const charge = renewalCharge(grossFor(BigInt(plan.amountMinor), quantity), BigInt(sub.balanceMinor), minimumCharge(scale));

    const cycle = await this.db.transaction(async (tx) => {
      const [{ n }] = (await tx.execute(sql`SELECT coalesce(max(number), 0)::int AS n FROM ${subscriptionCycles} WHERE subscription_id = ${sub.id} AND kind = 'cycle'`)) as unknown as Array<{ n: number }>;
      const paidByCredit = charge.dueMinor === 0n;
      const [c] = await tx
        .insert(subscriptionCycles)
        .values({
          subscriptionId: sub.id,
          merchantId: sub.merchantId,
          mode: sub.mode,
          kind: 'cycle',
          number: n + 1,
          planId: plan.id,
          quantity,
          asset: plan.asset,
          periodStart: start,
          periodEnd: end,
          amountMinor: grossFor(BigInt(plan.amountMinor), quantity).toString(),
          balanceAppliedMinor: charge.balanceAppliedMinor.toString(),
          dueMinor: charge.dueMinor.toString(),
          ...(paidByCredit ? { status: 'paid' as const, paidAt: now, closedAt: now } : {}),
        })
        .returning();
      const [after] = await tx
        .update(subscriptions)
        .set({
          planId: plan.id,
          quantity,
          pendingPlanId: null,
          pendingQuantity: null,
          balanceMinor: charge.balanceAfterMinor.toString(),
          billingAnchor: sub.status === 'trialing' || changed ? (anchor.getTime() === start.getTime() ? start : anchor) : (sub.billingAnchor ?? start),
          currentPeriodStart: start,
          currentPeriodEnd: end,
          ...(paidByCredit ? { status: 'active' as const, cyclesPaid: Math.max(sub.cyclesPaid, n + 1), nextBillingAt: end } : {}),
          updatedAt: now,
        })
        .where(eq(subscriptions.id, sub.id))
        .returning();
      if (changed) await activity(tx, sub.id, 'plan_changed', 'system', { to: plan.id, quantity, scheduled: true });
      if (paidByCredit) {
        await activity(tx, sub.id, 'charged', 'system', { cycleId: c.id, cycle: c.number, amount: '0', paidByCredit: major(charge.balanceAppliedMinor, scale) });
        const data = { ...subscriptionEventData(after, plan, scale), payment: null, cycle: { id: c.id, number: c.number, paidByCredit: true } };
        await recordMerchantEvent(tx, { merchantId: sub.merchantId, mode: sub.mode, type: 'subscription.charged', objectId: sub.id, data });
      }
      return paidByCredit ? null : c;
    });
    if (!cycle) return true;
    const [fresh] = await this.db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
    await this.chargeCycle(merchant, fresh, plan, cycle, opts);
    return true;
  }

  /**
   * Charges a bill on the subscription's saved method. Success and failure
   * are applied by the payment's own transaction (`apply-outcome.ts`); a
   * refusal *before* any payment exists — the method was revoked, the business
   * suspended — is recorded here, as the same kind of failed attempt, so
   * dunning treats it the same way.
   */
  private async chargeCycle(merchant: MerchantRow, sub: SubscriptionRow, plan: PlanRow, cycle: CycleRow, opts: { testOutcome?: TestOutcome } = {}) {
    const scale = await this.money.assetScale(cycle.asset);
    const period = `${day(cycle.periodStart)} – ${day(cycle.periodEnd)}`;
    const description = (cycle.kind === 'proration' ? `${plan.name} — plan change (${period})` : `${plan.name} — ${period}`).slice(0, 200);
    if (!sub.mandateId) {
      await this.db.transaction(async (tx) =>
        recordCycleFailure(tx, { cycle, paymentId: null, code: 'no_payment_method', message: 'There is no saved payment method to charge.', now: new Date(), clock: this.billingClock, scale }),
      );
      return null;
    }
    try {
      return await this.acquiring.chargeMandate(merchant, sub.mode, sub.mandateId, {
        amountMinor: BigInt(cycle.dueMinor),
        asset: cycle.asset,
        description,
        orderReference: `SUB-${sub.id.slice(0, 8).toUpperCase()}`,
        testOutcome: opts.testOutcome,
        source: 'subscription',
        subscription: { id: sub.id, cycleId: cycle.id },
      });
    } catch (e) {
      if (e instanceof DomainError) {
        const code = e.details?.[0]?.issue ?? e.code;
        await this.db.transaction(async (tx) =>
          recordCycleFailure(tx, { cycle, paymentId: null, code, message: e.message, now: new Date(), clock: this.billingClock, scale }),
        );
        return null;
      }
      throw e;
    }
  }

  /** Three days before a trial ends: the customer is told when, and how much. */
  private async trialNotice(sub: SubscriptionRow, now: Date): Promise<boolean> {
    const plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);
    const merchant = await this.merchantRow(sub.merchantId);
    const pending = sub.pendingPlanId ? await this.planById(sub.pendingPlanId) : null;
    const nextPlan = pending ?? plan;
    const charge = renewalCharge(grossFor(BigInt(nextPlan.amountMinor), sub.pendingQuantity ?? sub.quantity), BigInt(sub.balanceMinor), minimumCharge(scale));
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(subscriptions)
        .set({ trialNotifiedAt: now })
        .where(and(eq(subscriptions.id, sub.id), isNull(subscriptions.trialNotifiedAt), eq(subscriptions.status, 'trialing')))
        .returning();
      if (!row) return false;
      // Nothing will be charged if it is set to end with the trial: no warning to give.
      if (row.cancelAtPeriodEnd) return true;
      const amount = major(charge.dueMinor, scale)!;
      await activity(tx, sub.id, 'trial_ending_notice', 'system', { trialEnd: row.trialEnd!.toISOString(), amount });
      await recordMerchantEvent(tx, {
        merchantId: sub.merchantId,
        mode: sub.mode,
        type: 'subscription.trial_will_end',
        objectId: sub.id,
        data: { ...subscriptionEventData(row, plan, scale), upcoming: { at: row.trialEnd!.toISOString(), amount } },
      });
      if (sub.mode === 'live' && row.userId) {
        await enqueueEvent(
          tx,
          Topics.subscription.trialEnding,
          sub.id,
          {
            subscriptionId: sub.id,
            merchantId: sub.merchantId,
            merchantName: merchant.displayName,
            customerUserId: row.userId,
            planName: nextPlan.name,
            trialEndsAt: row.trialEnd!.toISOString(),
            asset: plan.asset,
            amount,
            trialEndsOn: day(row.trialEnd!),
            manageUrl: manageUrl(row.publicToken),
          },
          row.userId,
        );
      }
      return true;
    });
  }

  /** Ends a subscription in the caller's transaction: its open bill written off, its scheduled change dropped. */
  private async endNow(
    tx: Executor,
    sub: SubscriptionRow,
    plan: PlanRow,
    scale: number,
    by: 'customer' | 'merchant',
    reason: string | null,
    now: Date,
    actor: { kind: 'user' | 'api_key' | 'customer' | 'system'; id: string | null },
  ): Promise<void> {
    const [after] = await tx
      .update(subscriptions)
      .set({
        status: 'canceled',
        endedAt: now,
        endedReason: by,
        canceledAt: sub.canceledAt ?? now,
        cancelRequestedBy: sub.cancelRequestedBy ?? by,
        cancelReason: sub.cancelReason ?? reason,
        pastDueSince: null,
        nextBillingAt: null,
        pendingPlanId: null,
        pendingQuantity: null,
        updatedAt: now,
      })
      .where(and(eq(subscriptions.id, sub.id), inArray(subscriptions.status, ['incomplete', 'trialing', 'active', 'past_due'])))
      .returning();
    if (!after) return;
    await tx
      .update(subscriptionCycles)
      .set({ status: 'void', nextRetryAt: null, closedAt: now })
      .where(and(eq(subscriptionCycles.subscriptionId, sub.id), eq(subscriptionCycles.status, 'open')));
    await activity(tx, sub.id, 'canceled', actor.kind, { reason: by, ...(reason ? { note: reason } : {}) }, actor.id);
    await recordMerchantEvent(tx, {
      merchantId: sub.merchantId,
      mode: sub.mode,
      type: 'subscription.canceled',
      objectId: sub.id,
      data: { ...subscriptionEventData(after, plan, scale), reason: by },
    });
  }

  /** Lapses an `incomplete` subscription past its time — on read, as well as by the job. */
  private async expireIfDue(sub: SubscriptionRow, now = new Date()): Promise<SubscriptionRow> {
    if (sub.status !== 'incomplete' || !sub.incompleteExpiresAt || sub.incompleteExpiresAt > now) return sub;
    const plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);
    const expired = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(subscriptions)
        .set({ status: 'incomplete_expired', endedAt: now, endedReason: 'incomplete_expired', updatedAt: now })
        .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.status, 'incomplete')))
        .returning();
      if (!row) return null;
      await tx
        .update(subscriptionCycles)
        .set({ status: 'void', nextRetryAt: null, closedAt: now })
        .where(and(eq(subscriptionCycles.subscriptionId, sub.id), eq(subscriptionCycles.status, 'open')));
      await activity(tx, sub.id, 'expired', 'system', {});
      await recordMerchantEvent(tx, {
        merchantId: sub.merchantId,
        mode: sub.mode,
        type: 'subscription.canceled',
        objectId: sub.id,
        data: { ...subscriptionEventData(row, plan, scale), reason: 'incomplete_expired' },
      });
      return row;
    });
    if (expired) {
      const merchant = await this.merchantRow(sub.merchantId);
      await this.expireOpenSessions(merchant, expired);
      return expired;
    }
    const [current] = await this.db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
    return current;
  }

  // ===================================================================================
  // Setting up a method without a payment
  // ===================================================================================

  /** The signed-in user starting a live subscription — its subscriber, if it already has one. */
  private payerFor(sub: SubscriptionRow, payer: Payer): Payer {
    if (sub.userId && sub.userId !== payer.userId) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'This subscription belongs to another FinFusion account.', [{ issue: 'other_subscriber' }]);
    }
    return payer;
  }

  /**
   * The values for a mandate granted without a payment (ADR note in 0007):
   * a wallet under a fresh step-up; a card under a step-up **and** a
   * zero-amount check on the network, whose token is sealed like any other.
   */
  private async setupMandate(
    merchant: MerchantRow,
    sub: SubscriptionRow,
    plan: PlanRow,
    payer: Payer | null,
    input: MethodInput,
    testOutcome: unknown,
  ): Promise<typeof paymentMandates.$inferInsert> {
    const method = input.method;
    if (method !== 'wallet' && method !== 'card') bad('method', 'method must be wallet or card');
    const settings = await this.settings.get(merchant.id);
    const chosen: PaymentMethod = method;
    if (!settings.defaultMethods.includes(chosen)) bad('method', `This business does not take ${chosen} payments.`, 'method_not_allowed');
    const base = { merchantId: merchant.id, mode: sub.mode, customerId: sub.customerId, method: chosen, createdVia: 'setup' as const, createdFromPaymentId: null };

    if (sub.mode === 'test') {
      if (testOutcome === 'decline') {
        throw new DomainError(ErrorCode.DECLINED, method === 'card' ? 'The test card was declined.' : 'The test wallet could not be used.', [
          { issue: method === 'card' ? 'card_declined' : 'insufficient_funds' },
        ]);
      }
      return { ...base, userId: null, ...(method === 'card' ? { cardLast4: '4242', cardScheme: 'visa', cardExpMonth: 12, cardExpYear: new Date().getUTCFullYear() + 3 } : {}) };
    }

    if (!payer) throw new DomainError(ErrorCode.UNAUTHENTICATED, 'Sign in to FinFusion to continue.');
    if (!payer.stepUp) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Letting this business charge you later needs you to confirm it is you.', [{ issue: 'mandate_consent' }]);
    }
    if (method === 'wallet') return { ...base, userId: payer.userId };

    if (!isUuid(input.cardId)) bad('cardId', 'Choose a card', 'required');
    await this.card.register(merchant.id, networkProfile(merchant));
    const verified = await this.card.cardholderVerify(merchant.id, { userId: payer.userId, cardId: input.cardId, asset: plan.asset });
    const sealed = seal(verified.credential.token, this.key);
    return {
      ...base,
      userId: payer.userId,
      cardTokenEnc: sealed.ciphertext,
      cardTokenIv: sealed.iv,
      cardTokenTag: sealed.tag,
      cardLast4: verified.credential.last4,
      cardScheme: verified.credential.scheme,
      cardExpMonth: verified.credential.expMonth,
      cardExpYear: verified.credential.expYear,
    };
  }

  // ===================================================================================
  // Helpers
  // ===================================================================================

  private async detail(sub: SubscriptionRow) {
    const plan = await this.planById(sub.planId);
    const scale = await this.money.assetScale(plan.asset);
    const [[customer], cycles, timeline, mandate] = await Promise.all([
      this.db.select().from(customers).where(eq(customers.id, sub.customerId)),
      this.db.select().from(subscriptionCycles).where(eq(subscriptionCycles.subscriptionId, sub.id)).orderBy(desc(subscriptionCycles.createdAt)).limit(50),
      this.db.select().from(subscriptionActivity).where(eq(subscriptionActivity.subscriptionId, sub.id)).orderBy(asc(subscriptionActivity.seq)).limit(500),
      sub.mandateId ? this.db.select().from(paymentMandates).where(eq(paymentMandates.id, sub.mandateId)) : Promise.resolve([]),
    ]);
    const open = cycles.find((c) => c.status === 'open') ?? null;
    const pending = sub.pendingPlanId ? await this.planById(sub.pendingPlanId) : null;
    const attempts = await this.db
      .select({ id: payments.id, status: payments.status, amountMinor: payments.amountMinor, cycleId: payments.subscriptionCycleId, failureCode: payments.failureCode, failureMessage: payments.failureMessage, createdAt: payments.createdAt })
      .from(payments)
      .where(eq(payments.subscriptionId, sub.id))
      .orderBy(desc(payments.createdAt))
      .limit(50);
    return {
      ...subscriptionView(sub, plan, customer ?? null, scale, this.ctx(scale, open, pending)),
      paymentMethod: mandate[0] ? mandateView(mandate[0]) : null,
      cycles: cycles.map((c) => cycleView(c, scale)),
      payments: attempts.map((a) => ({
        id: a.id,
        status: a.status,
        amount: major(a.amountMinor, scale),
        cycleId: a.cycleId,
        failure: a.failureCode ? { code: a.failureCode, message: a.failureMessage } : null,
        createdAt: a.createdAt.toISOString(),
      })),
      timeline: timeline.map(activityView),
    };
  }

  private ctx(scale: number, open?: CycleRow | null, pendingPlan?: PlanRow | null) {
    return { webUrl: this.env.WEB_URL, minimumMinor: minimumCharge(scale), openCycle: open ?? null, pendingPlan: pendingPlan ?? null };
  }

  async subRow(merchantId: string, mode: KeyMode, id: string): Promise<SubscriptionRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Subscription not found');
    const [row] = await this.db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.id, id), eq(subscriptions.merchantId, merchantId), eq(subscriptions.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Subscription not found');
    return this.expireIfDue(row);
  }

  private async mineRow(userId: string, id: string): Promise<SubscriptionRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Subscription not found');
    const [row] = await this.db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId), eq(subscriptions.mode, 'live')))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Subscription not found');
    return row;
  }

  private async byToken(token: string) {
    if (!/^[A-Za-z0-9]{24}$/.test(token)) throw new DomainError(ErrorCode.NOT_FOUND, 'Subscription not found');
    const [row] = await this.db
      .select({ sub: subscriptions, merchant: merchants })
      .from(subscriptions)
      .innerJoin(merchants, eq(merchants.id, subscriptions.merchantId))
      .where(eq(subscriptions.publicToken, token))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Subscription not found');
    return row;
  }

  private async planRow(merchantId: string, mode: KeyMode, id: string): Promise<PlanRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Plan not found');
    const [row] = await this.db
      .select()
      .from(plans)
      .where(and(eq(plans.id, id), eq(plans.merchantId, merchantId), eq(plans.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Plan not found');
    return row;
  }

  private async planById(id: string): Promise<PlanRow> {
    const [row] = await this.db.select().from(plans).where(eq(plans.id, id));
    return row;
  }

  private async plansById(ids: string[]): Promise<Map<string, PlanRow>> {
    const out = new Map<string, PlanRow>();
    if (ids.length === 0) return out;
    for (const p of await this.db.select().from(plans).where(inArray(plans.id, [...new Set(ids)]))) out.set(p.id, p);
    return out;
  }

  private async merchantRow(id: string): Promise<MerchantRow> {
    const [m] = await this.db.select().from(merchants).where(eq(merchants.id, id));
    if (!m) throw new DomainError(ErrorCode.NOT_FOUND, 'Merchant not found');
    return m;
  }

  private async openCycle(subscriptionId: string): Promise<CycleRow | null> {
    const [c] = await this.db
      .select()
      .from(subscriptionCycles)
      .where(and(eq(subscriptionCycles.subscriptionId, subscriptionId), eq(subscriptionCycles.status, 'open')))
      .limit(1);
    return c ?? null;
  }

  private async openCycles(ids: string[]): Promise<Map<string, CycleRow>> {
    const out = new Map<string, CycleRow>();
    if (ids.length === 0) return out;
    const rows = await this.db
      .select()
      .from(subscriptionCycles)
      .where(and(inArray(subscriptionCycles.subscriptionId, ids), eq(subscriptionCycles.status, 'open')));
    for (const r of rows) out.set(r.subscriptionId, r);
    return out;
  }

  /** A payment for this bill whose outcome is not known yet. */
  private async inFlight(cycleId: string): Promise<boolean> {
    const [p] = await this.db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.subscriptionCycleId, cycleId), inArray(payments.status, ['processing', 'requires_action'])))
      .limit(1);
    return !!p;
  }

  private async subscriberCounts(planIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (planIds.length === 0) return out;
    const rows = await this.db
      .select({ planId: subscriptions.planId, n: sql<number>`count(*)::int` })
      .from(subscriptions)
      .where(and(inArray(subscriptions.planId, planIds), inArray(subscriptions.status, [...RUNNING])))
      .groupBy(subscriptions.planId);
    for (const r of rows) out.set(r.planId, Number(r.n));
    return out;
  }

  private async expireOpenSessions(merchant: MerchantRow, sub: SubscriptionRow) {
    const open = await this.db
      .select({ id: checkoutSessions.id })
      .from(checkoutSessions)
      .where(and(eq(checkoutSessions.source, 'subscription'), eq(checkoutSessions.sourceRef, sub.id), eq(checkoutSessions.status, 'open')));
    for (const s of open) await this.sessions.expire(merchant.id, sub.mode, s.id).catch(() => undefined);
  }

  private async scales(assets: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const a of new Set(assets)) out.set(a, await this.money.assetScale(a));
    return out;
  }

  private async asset(raw: unknown): Promise<string> {
    const asset = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if (!(await this.money.fiatAssets()).includes(asset)) bad('asset', 'asset must be a currency this business can take', 'unsupported');
    return asset;
  }

  private planName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || name.length > 80) bad('name', 'name must be 1–80 characters');
    return name;
  }

  private planAmount(raw: unknown, scale: number, asset: string): bigint {
    if (raw === undefined || raw === null) bad('amount', 'amount is required', 'required');
    const amount = parseAmount(raw, scale);
    assertChargeable(amount, scale, asset);
    return amount;
  }

  private cadence(rawInterval: unknown, rawCount: unknown): { interval: PlanInterval; intervalCount: number } {
    if (typeof rawInterval !== 'string' || !(PLAN_INTERVALS as readonly string[]).includes(rawInterval)) {
      bad('interval', `interval must be one of ${PLAN_INTERVALS.join(', ')}`);
    }
    const interval = rawInterval as PlanInterval;
    const intervalCount = wholeNumber(rawCount, 'intervalCount', 1, INTERVAL_COUNT_MAX[interval]) ?? 1;
    return { interval, intervalCount };
  }

  private proration(raw: unknown): 'prorate' | 'none' | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (raw !== 'prorate' && raw !== 'none') bad('proration', 'proration must be prorate or none');
    return raw;
  }

}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
