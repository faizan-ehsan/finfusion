import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { DB, type EngagementDb } from '../db/db.module.js';
import {
  campaigns,
  pointsTransactions,
  rewardEvents,
  rewardGrants,
  type CampaignRow,
  type CampaignTrigger,
  type PointsTxRow,
  type RewardEventRow,
  type RewardGrantRow,
  type RewardMetric,
} from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import { loadEngagementEnv } from '../config/env.js';
import { enqueueEvent } from '../events/outbox.js';
import { toRupees } from '../common/money.js';
import { keysetOrder, keysetPage, keysetWhere, where } from '../common/query.js';
import { RewardLedger } from './reward-ledger.js';
import { cashbackFor, pkrMinor, pointsFor } from './rewards.math.js';
import { pktDayStart } from '../agents/cash.service.js';

/** The topics payments and merchant forward here (their outboxes' second destination, ADR-019). */
export const FORWARDED_TOPICS: Record<string, RewardMetric> = {
  [Topics.bill.paid]: 'bill',
  [Topics.topup.completed]: 'topup',
  [Topics.pay.p2pSent]: 'p2p',
  [Topics.merchant.paymentSucceeded]: 'merchant',
};

const TRIGGER_OF: Partial<Record<RewardMetric, CampaignTrigger>> = { bill: 'bill_paid', topup: 'topup', merchant: 'merchant_payment' };


/** Something else in the module wants to hear about a processed event — referrals. */
export type EventListener = (event: RewardEventRow) => Promise<void>;

export interface GrantView {
  id: string;
  kind: RewardGrantRow['kind'];
  campaign: { code: string; name: string };
  status: RewardGrantRow['status'];
  asset: 'PKR';
  amount: string;
  basis: string | null;
  description: string;
  createdAt: string;
}

export interface PointsView {
  id: string;
  kind: 'earn' | 'redeem';
  points: number;
  value: string;
  status: PointsTxRow['status'];
  description: string;
  createdAt: string;
}

/**
 * Cashback, loyalty points, and the events that earn them (M07, P7.3).
 *
 * ## Where the events come from
 *
 * Payments and merchant forward four topics from their outboxes — a bill paid,
 * a top-up, a P2P send, a merchant payment — to `POST /internal/rewards/events`
 * (a second destination with its own retry, so a reward is never lost to a
 * notification failing). Each is stored once by its event id and processed
 * once; the job retries any whose processing an outage interrupted.
 *
 * ## What an event earns
 *
 * - **Cashback** (S36): every active cashback campaign whose trigger and
 *   category match — 10% of a bill, at most Rs 200, from a Rs 100,000 budget —
 *   paid once per campaign per event.
 * - **Points** (S37): one per Rs 100 of PKR *spend* (bills, top-ups, shops).
 *   Not on a transfer to a friend: two people could send the same money back
 *   and forth and earn on every lap.
 * - **A referral's first payment**, and **mission progress** — read from the
 *   same stored events by `ProgramsService`.
 */
@Injectable()
export class RewardsService {
  private readonly logger = new Logger(RewardsService.name);
  private readonly env = loadEngagementEnv();
  private readonly listeners: EventListener[] = [];

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly ledger: RewardLedger,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** `ProgramsService` registers for referral qualification; kept as a hook so neither imports the other's internals. */
  onEvent(listener: EventListener): void {
    this.listeners.push(listener);
  }

  // --- Events in -----------------------------------------------------------------

  /**
   * `POST /internal/rewards/events` — one forwarded event. Stored by its id (a
   * redelivery is answered `duplicate`), then processed; a processing failure
   * is the job's to retry, never the sender's.
   */
  async ingest(topic: unknown, envelope: unknown): Promise<{ stored: boolean; processed: boolean }> {
    const name = typeof topic === 'string' ? topic : '';
    const metric = FORWARDED_TOPICS[name];
    const env = (envelope ?? {}) as { id?: unknown; type?: unknown; occurredAt?: unknown; payload?: Record<string, unknown> };
    if (!metric || typeof env.id !== 'string' || env.type !== name || !env.payload) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Not a forwarded rewards event', [{ field: 'topic', issue: 'unsupported' }]);
    }
    const p = env.payload;
    const userId = metric === 'bill' || metric === 'topup' ? p.userId : metric === 'p2p' ? p.fromUserId : p.customerUserId;
    const sourceId = metric === 'bill' ? p.billId : metric === 'topup' ? p.topupId : p.paymentId;
    if (typeof userId !== 'string' || typeof sourceId !== 'string') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'The event does not name its user and movement', [{ field: 'event', issue: 'malformed' }]);
    }
    const occurred = typeof env.occurredAt === 'string' && !Number.isNaN(Date.parse(env.occurredAt)) ? new Date(env.occurredAt) : new Date();
    const [row] = await this.db
      .insert(rewardEvents)
      .values({
        eventId: env.id,
        topic: name,
        userId,
        metric,
        sourceId,
        asset: typeof p.asset === 'string' ? p.asset : 'UNKNOWN',
        amountMinor: pkrMinor(p.asset, p.amount).toString(),
        category: typeof p.category === 'string' ? p.category : null,
        occurredAt: occurred,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) return { stored: false, processed: false };
    return { stored: true, processed: await this.process(row) };
  }

  /** What one event earns. True once every part of it is done. */
  async process(event: RewardEventRow): Promise<boolean> {
    try {
      const amount = BigInt(event.amountMinor);
      if (event.asset === 'PKR' && amount > 0n && this.env.REWARDS_SPEND_METRICS.includes(event.metric)) {
        await this.cashback(event, amount);
        const { points, valueMinor } = pointsFor(amount, BigInt(this.env.POINTS_EARN_UNIT_MINOR), BigInt(this.env.POINT_VALUE_MINOR));
        await this.ledger.earnPoints({
          userId: event.userId,
          points,
          valueMinor,
          sourceKind: 'event',
          sourceId: event.eventId,
          description: `${points} points for ${describe(event)}`,
        });
      }
      for (const l of this.listeners) await l(event);
      await this.db.update(rewardEvents).set({ processedAt: new Date(), lastError: null }).where(eq(rewardEvents.eventId, event.eventId));
      return true;
    } catch (e) {
      await this.db
        .update(rewardEvents)
        .set({ attempts: sql`${rewardEvents.attempts} + 1`, lastError: (e as Error).message.slice(0, 300) })
        .where(eq(rewardEvents.eventId, event.eventId));
      this.logger.warn(`reward event ${event.eventId} not processed yet: ${(e as Error).message}`);
      return false;
    }
  }

  private async cashback(event: RewardEventRow, amount: bigint): Promise<void> {
    const trigger = TRIGGER_OF[event.metric];
    if (!trigger) return;
    const live = await this.db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.kind, 'cashback'), eq(campaigns.status, 'active'), eq(campaigns.trigger, trigger)));
    for (const c of live) {
      if (c.category && c.category !== event.category) continue;
      if (c.perUserLimit) {
        const [{ n }] = (await this.db.execute(sql`
          SELECT count(*)::int AS n FROM engagement.reward_grants
          WHERE campaign_id = ${c.id}::uuid AND user_id = ${event.userId}::uuid AND status <> 'failed'
        `)) as unknown as Array<{ n: number }>;
        if (n >= c.perUserLimit) continue;
      }
      const value = cashbackFor(amount, c.percentBps ?? 0, BigInt(c.maxPerGrantMinor ?? '0'));
      const grant = await this.ledger.reserve({
        campaign: c,
        userId: event.userId,
        kind: 'cashback',
        sourceKind: 'event',
        sourceId: event.eventId,
        amountMinor: value,
        basisMinor: amount,
        description: `${c.name}: ${describe(event)}`,
        partial: true,
      });
      if (grant) await this.ledger.payGrant(grant, (exec, posted, campaign) => this.afterGrant(exec, posted, campaign));
    }
  }

  /** Events a posted grant owes: a cashback is announced; a referral's is written by `ProgramsService`. */
  async afterGrant(exec: Executor, posted: RewardGrantRow, campaign: CampaignRow): Promise<void> {
    if (posted.kind !== 'cashback') return;
    await enqueueEvent(exec, Topics.cashback.granted, posted.id, {
      grantId: posted.id,
      userId: posted.userId,
      campaignCode: campaign.code,
      campaignName: campaign.name,
      asset: 'PKR',
      amount: toRupees(posted.amountMinor),
      basis: posted.basisMinor ? toRupees(posted.basisMinor) : null,
      entryId: posted.entryId!,
    });
  }

  /** Events whose processing an outage interrupted. */
  async retryEvents(now = new Date()): Promise<number> {
    const due = await this.db
      .select()
      .from(rewardEvents)
      .where(and(isNull(rewardEvents.processedAt), lt(rewardEvents.receivedAt, new Date(now.getTime() - 15_000)), lt(rewardEvents.attempts, 20)))
      .orderBy(rewardEvents.receivedAt)
      .limit(50);
    let done = 0;
    for (const e of due) if (await this.process(e)) done++;
    return done;
  }

  // --- Points ----------------------------------------------------------------------

  /** A person's points: posted earns, less every redemption that is not failed — so two at once cannot spend the same points. */
  async pointsBalance(userId: string): Promise<{ points: number; earned: number; redeemed: number }> {
    const [r] = (await this.db.execute(sql`
      SELECT coalesce(sum(points) FILTER (WHERE kind = 'earn' AND status = 'posted'), 0)::bigint AS earned,
             coalesce(sum(points) FILTER (WHERE kind = 'redeem' AND status <> 'failed'), 0)::bigint AS redeemed
      FROM engagement.points_transactions WHERE user_id = ${userId}::uuid
    `)) as unknown as Array<{ earned: string; redeemed: string }>;
    const earned = Number(r?.earned ?? 0);
    const redeemed = Number(r?.redeemed ?? 0);
    return { points: earned - redeemed, earned, redeemed };
  }

  /**
   * `POST /rewards/redeem` — S38: points to rupees in the wallet, at least 500
   * at a time. The balance check and the redemption row are one transaction
   * under the person's lock.
   */
  async redeem(userId: string, pointsRaw: unknown): Promise<PointsView> {
    const points = typeof pointsRaw === 'number' ? pointsRaw : typeof pointsRaw === 'string' && /^\d{1,9}$/.test(pointsRaw) ? Number(pointsRaw) : NaN;
    if (!Number.isInteger(points) || points <= 0) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'points must be a whole number', [{ field: 'points', issue: 'malformed' }]);
    }
    const min = this.env.POINTS_MIN_REDEEM;
    if (points < min) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `You can redeem from ${min} points.`, [{ field: 'points', issue: 'below_minimum' }]);
    }
    const valueMinor = BigInt(points) * BigInt(this.env.POINT_VALUE_MINOR);
    const row = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`points:${userId}`}))`);
      const [r] = (await tx.execute(sql`
        SELECT coalesce(sum(points) FILTER (WHERE kind = 'earn' AND status = 'posted'), 0)
             - coalesce(sum(points) FILTER (WHERE kind = 'redeem' AND status <> 'failed'), 0) AS balance
        FROM engagement.points_transactions WHERE user_id = ${userId}::uuid
      `)) as unknown as Array<{ balance: string }>;
      const balance = Number(r?.balance ?? 0);
      if (balance < points) {
        throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, `You have ${balance} points.`, [{ field: 'points', issue: 'not_enough_points' }]);
      }
      const [inserted] = await tx
        .insert(pointsTransactions)
        .values({
          userId,
          kind: 'redeem',
          points,
          valueMinor: valueMinor.toString(),
          sourceKind: 'request',
          sourceId: randomUUID(),
          description: `${points} points to Rs ${toRupees(valueMinor)}`,
        })
        .returning();
      return inserted;
    });
    return pointsView(await this.ledger.postPoints(row));
  }

  async pointsHistory(userId: string, q: { limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select()
      .from(pointsTransactions)
      .where(where(eq(pointsTransactions.userId, userId), keysetWhere(pointsTransactions.createdAt, pointsTransactions.id, q.cursor)))
      .orderBy(...keysetOrder(pointsTransactions.createdAt, pointsTransactions.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    return { data: page.data.map(pointsView), meta: page.meta };
  }

  // --- Grants ----------------------------------------------------------------------

  async grantsOf(userId: string, q: { kind?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select({ g: rewardGrants, c: { code: campaigns.code, name: campaigns.name } })
      .from(rewardGrants)
      .innerJoin(campaigns, eq(campaigns.id, rewardGrants.campaignId))
      .where(
        where(
          eq(rewardGrants.userId, userId),
          q.kind ? eq(rewardGrants.kind, q.kind as RewardGrantRow['kind']) : undefined,
          keysetWhere(rewardGrants.createdAt, rewardGrants.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(rewardGrants.createdAt, rewardGrants.id))
      .limit(limit + 1);
    const page = keysetPage(
      rows.map((r) => ({ ...r, createdAt: r.g.createdAt, id: r.g.id })),
      limit,
    );
    return { data: page.data.map((r) => grantView(r.g, r.c)), meta: page.meta };
  }

  /** `GET /rewards` — the hub (web #57, mobile #44): what is running, what you earned, your points. */
  async hub(userId: string) {
    const [active, recent, points, totals] = await Promise.all([
      this.db.select().from(campaigns).where(eq(campaigns.status, 'active')).orderBy(campaigns.createdAt),
      this.grantsOf(userId, { limit: '10' }),
      this.pointsBalance(userId),
      this.db.execute(sql`
        SELECT kind, coalesce(sum(amount_minor), 0)::text AS total
        FROM engagement.reward_grants WHERE user_id = ${userId}::uuid AND status = 'posted' GROUP BY kind
      `) as unknown as Promise<Array<{ kind: string; total: string }>>,
    ]);
    const total = (k: string) => BigInt(totals.find((t) => t.kind === k)?.total ?? '0');
    const pointValue = BigInt(this.env.POINT_VALUE_MINOR);
    return {
      asset: 'PKR' as const,
      campaigns: active.map(campaignCard),
      points: {
        balance: points.points,
        value: toRupees(BigInt(points.points) * pointValue),
        earned: points.earned,
        redeemed: points.redeemed,
        minRedeem: this.env.POINTS_MIN_REDEEM,
        redeemable: points.points >= this.env.POINTS_MIN_REDEEM,
        rule: `1 point for every Rs ${toRupees(BigInt(this.env.POINTS_EARN_UNIT_MINOR))} on bills, top-ups and shops; ${Math.round(100 / Number(pointValue))} points = Rs 1`,
      },
      earned: {
        cashback: toRupees(total('cashback')),
        referrals: toRupees(total('referral_inviter') + total('referral_invitee')),
        promo: toRupees(total('promo')),
        missions: toRupees(total('mission')),
        total: toRupees(total('cashback') + total('referral_inviter') + total('referral_invitee') + total('promo') + total('mission')),
      },
      recent: recent.data,
    };
  }

  /**
   * `GET /rewards/series` — what you earned, day by day (Pakistan days), for the
   * hub's "rewards earned" chart (M07 §2: "Charts: … rewards earned"). Posted
   * grants by kind and points earned; days with nothing are zeros, so the
   * chart's axis is the calendar, not the activity.
   */
  async series(userId: string, q: { days?: string }, now = new Date()) {
    const days = Math.min(Math.max(Number.parseInt(q.days ?? '30', 10) || 30, 7), 90);
    const start = new Date(pktDayStart(now).getTime() - (days - 1) * 86_400_000);
    const [grants, points] = await Promise.all([
      this.db.execute(sql`
        SELECT to_char(created_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS day,
          coalesce(sum(amount_minor) FILTER (WHERE kind = 'cashback'), 0)::text AS cashback,
          coalesce(sum(amount_minor) FILTER (WHERE kind IN ('referral_inviter', 'referral_invitee')), 0)::text AS referrals,
          coalesce(sum(amount_minor) FILTER (WHERE kind = 'promo'), 0)::text AS promo,
          coalesce(sum(amount_minor) FILTER (WHERE kind = 'mission'), 0)::text AS missions
        FROM engagement.reward_grants
        WHERE user_id = ${userId}::uuid AND status = 'posted' AND created_at >= ${start.toISOString()}::timestamptz
        GROUP BY 1
      `) as unknown as Promise<Array<{ day: string; cashback: string; referrals: string; promo: string; missions: string }>>,
      this.db.execute(sql`
        SELECT to_char(created_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS day, coalesce(sum(points), 0)::int AS points
        FROM engagement.points_transactions
        WHERE user_id = ${userId}::uuid AND kind = 'earn' AND status = 'posted' AND created_at >= ${start.toISOString()}::timestamptz
        GROUP BY 1
      `) as unknown as Promise<Array<{ day: string; points: number }>>,
    ]);
    const g = new Map(grants.map((r) => [r.day, r]));
    const p = new Map(points.map((r) => [r.day, r.points]));
    const series = [];
    let total = 0n;
    let totalPoints = 0;
    for (let i = 0; i < days; i++) {
      const day = new Date(start.getTime() + i * 86_400_000 + 5 * 3_600_000).toISOString().slice(0, 10);
      const r = g.get(day);
      const sum = BigInt(r?.cashback ?? '0') + BigInt(r?.referrals ?? '0') + BigInt(r?.promo ?? '0') + BigInt(r?.missions ?? '0');
      total += sum;
      totalPoints += p.get(day) ?? 0;
      series.push({
        day,
        cashback: toRupees(r?.cashback ?? '0'),
        referrals: toRupees(r?.referrals ?? '0'),
        promo: toRupees(r?.promo ?? '0'),
        missions: toRupees(r?.missions ?? '0'),
        total: toRupees(sum),
        points: p.get(day) ?? 0,
      });
    }
    return { asset: 'PKR' as const, days, series, totals: { earned: toRupees(total), points: totalPoints } };
  }

  /** For the hub's "recent" list and the admin: newest grants with their campaign. */
  async recentGrantsOfCampaign(campaignId: string, limit = 20): Promise<GrantView[]> {
    const rows = await this.db
      .select({ g: rewardGrants, c: { code: campaigns.code, name: campaigns.name } })
      .from(rewardGrants)
      .innerJoin(campaigns, eq(campaigns.id, rewardGrants.campaignId))
      .where(eq(rewardGrants.campaignId, campaignId))
      .orderBy(desc(rewardGrants.createdAt))
      .limit(limit);
    return rows.map((r) => grantView(r.g, r.c));
  }
}

function describe(e: RewardEventRow): string {
  const rs = `Rs ${toRupees(e.amountMinor)}`;
  switch (e.metric) {
    case 'bill':
      return `a ${rs} ${e.category ?? ''} bill`.replace(/\s+/g, ' ');
    case 'topup':
      return `a ${rs} top-up`;
    case 'merchant':
      return `${rs} at a shop`;
    default:
      return `a ${rs} payment`;
  }
}

export function grantView(g: RewardGrantRow, c: { code: string; name: string }): GrantView {
  return {
    id: g.id,
    kind: g.kind,
    campaign: c,
    status: g.status,
    asset: 'PKR',
    amount: toRupees(g.amountMinor),
    basis: g.basisMinor ? toRupees(g.basisMinor) : null,
    description: g.description,
    createdAt: g.createdAt.toISOString(),
  };
}

export function pointsView(p: PointsTxRow): PointsView {
  return {
    id: p.id,
    kind: p.kind,
    points: Number(p.points),
    value: toRupees(p.valueMinor),
    status: p.status,
    description: p.description,
    createdAt: p.createdAt.toISOString(),
  };
}

/** A campaign as a customer sees it: what it pays, not its budget. */
export function campaignCard(c: CampaignRow) {
  return {
    code: c.code,
    name: c.name,
    description: c.description,
    kind: c.kind,
    trigger: c.trigger,
    category: c.category,
    percent: c.percentBps !== null ? c.percentBps / 100 : null,
    maxPerGrant: c.maxPerGrantMinor ? toRupees(c.maxPerGrantMinor) : null,
    endsAt: c.endsAt?.toISOString() ?? null,
  };
}
