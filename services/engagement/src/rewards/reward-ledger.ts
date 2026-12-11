import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { AGENT_ASSET, engagementTemplates, type LedgerEntryInput } from '@finfusion/ledger-kit';
import { DB, type EngagementDb } from '../db/db.module.js';
import { campaigns, pointsTransactions, rewardGrants, type CampaignRow, type GrantKind, type PointsTxRow, type RewardGrantRow } from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import { MoneyClient } from '../clients/money.client.js';
import { EngagementMetrics } from '../metrics/engagement.metrics.js';

const RECONCILE_AFTER_MS = 30_000;

export interface GrantRequest {
  campaign: CampaignRow;
  userId: string;
  kind: GrantKind;
  sourceKind: string;
  sourceId: string;
  amountMinor: bigint;
  basisMinor?: bigint;
  description: string;
  /** Pay what is left of the budget when it cannot cover all of it (cashback); otherwise all or nothing. */
  partial?: boolean;
}

/**
 * The one place rewards touch the ledger — the agent operations' shape (P7.1)
 * applied to grants and points:
 *
 * 1. **Reserve.** In one transaction, with the campaign row locked: check it is
 *    active and in its window, take the amount from what is left of its budget,
 *    and write the grant `pending` — keyed by what earned it, so the same event
 *    can never pay twice. A campaign whose budget runs out ends itself.
 * 2. **Post** S36 (money) or S37/S38 (points) with a key derived from the row.
 * 3. **Mark** `posted`, with the entry id; `after` runs in that transaction, so
 *    an event about the grant commits with it or not at all.
 *
 * A refusal from the ledger marks the row `failed` and gives the budget back;
 * an outage leaves it `pending`, and the job re-posts it with the same key.
 */
@Injectable()
export class RewardLedger {
  private readonly logger = new Logger(RewardLedger.name);

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly money: MoneyClient,
    @Optional() private readonly metrics?: EngagementMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Step 1. Null when the campaign cannot pay (not active, out of its window, no budget) or it already paid this. */
  async reserve(req: GrantRequest, now = new Date()): Promise<RewardGrantRow | null> {
    if (req.amountMinor <= 0n) return null;
    return this.db.transaction(async (tx) => {
      const [c] = (await tx.execute(sql`
        SELECT id, status, budget_minor::text AS budget, spent_minor::text AS spent, starts_at, ends_at
        FROM engagement.campaigns WHERE id = ${req.campaign.id}::uuid FOR UPDATE
      `)) as unknown as Array<{ id: string; status: string; budget: string; spent: string; starts_at: Date | null; ends_at: Date | null }>;
      if (!c || c.status !== 'active') return null;
      if (c.starts_at && new Date(c.starts_at) > now) return null;
      if (c.ends_at && new Date(c.ends_at) <= now) return null;
      const left = BigInt(c.budget) - BigInt(c.spent);
      if (left <= 0n) return null;
      let amount = req.amountMinor;
      if (amount > left) {
        if (!req.partial) return null;
        amount = left;
      }
      const [grant] = await tx
        .insert(rewardGrants)
        .values({
          campaignId: req.campaign.id,
          userId: req.userId,
          kind: req.kind,
          sourceKind: req.sourceKind,
          sourceId: req.sourceId,
          amountMinor: amount.toString(),
          basisMinor: req.basisMinor?.toString() ?? null,
          description: req.description.slice(0, 200),
        })
        .onConflictDoNothing()
        .returning();
      if (!grant) return null;
      const exhausted = amount === left;
      await tx
        .update(campaigns)
        .set({ spentMinor: sql`${campaigns.spentMinor} + ${amount.toString()}::numeric`, ...(exhausted ? { status: 'ended' as const } : {}), updatedAt: new Date() })
        .where(eq(campaigns.id, req.campaign.id));
      return grant;
    });
  }

  /** Steps 2 and 3 for money (S36). */
  async payGrant(grant: RewardGrantRow, after?: (exec: Executor, posted: RewardGrantRow, campaign: CampaignRow) => Promise<void>): Promise<RewardGrantRow> {
    const [campaign] = await this.db.select().from(campaigns).where(eq(campaigns.id, grant.campaignId)).limit(1);
    const entry = engagementTemplates.reward({
      grantId: grant.id,
      campaign: campaign.code,
      userId: grant.userId,
      asset: AGENT_ASSET,
      amountMinor: BigInt(grant.amountMinor),
      kind: grant.kind,
    });
    let entryId: string;
    try {
      entryId = (await this.money.postEntry(entry)).entryId;
    } catch (e) {
      if (e instanceof DomainError) {
        await this.db.transaction(async (tx) => {
          const [failed] = await tx
            .update(rewardGrants)
            .set({ status: 'failed', failureCode: e.code, completedAt: new Date() })
            .where(and(eq(rewardGrants.id, grant.id), eq(rewardGrants.status, 'pending')))
            .returning();
          if (failed) {
            await tx
              .update(campaigns)
              .set({ spentMinor: sql`${campaigns.spentMinor} - ${grant.amountMinor}::numeric`, updatedAt: new Date() })
              .where(eq(campaigns.id, grant.campaignId));
          }
        });
        this.logger.warn(`grant ${grant.id} refused by the ledger: ${e.message}`);
        return { ...grant, status: 'failed', failureCode: e.code };
      }
      throw e;
    }
    const posted = await this.db.transaction(async (exec) => {
      const [row] = await exec
        .update(rewardGrants)
        .set({ status: 'posted', entryId, completedAt: new Date() })
        .where(and(eq(rewardGrants.id, grant.id), eq(rewardGrants.status, 'pending')))
        .returning();
      if (!row) {
        const [again] = await exec.select().from(rewardGrants).where(eq(rewardGrants.id, grant.id)).limit(1);
        return { row: again, fresh: false };
      }
      if (after) await after(exec, row, campaign);
      return { row, fresh: true };
    });
    if (posted.fresh) this.metrics?.rewardsPaidRupees.inc({ kind: grant.kind }, Number(BigInt(grant.amountMinor)) / 100);
    return posted.row;
  }

  /** Reserve and pay in one call — for the request paths, where the person is waiting. */
  async grant(req: GrantRequest, after?: (exec: Executor, posted: RewardGrantRow, campaign: CampaignRow) => Promise<void>): Promise<RewardGrantRow | null> {
    const g = await this.reserve(req);
    if (!g) return null;
    try {
      return await this.payGrant(g, after);
    } catch (e) {
      // An outage after reserving: the job pays it. The person sees it pending.
      this.logger.warn(`grant ${g.id} pending: ${(e as Error).message}`);
      return g;
    }
  }

  /** S37: points earned, keyed by what earned them. Null when they were already earned. */
  async earnPoints(input: { userId: string; points: bigint; valueMinor: bigint; sourceKind: string; sourceId: string; description: string }): Promise<PointsTxRow | null> {
    if (input.points <= 0n) return null;
    const [row] = await this.db
      .insert(pointsTransactions)
      .values({
        userId: input.userId,
        kind: 'earn',
        points: Number(input.points),
        valueMinor: input.valueMinor.toString(),
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        description: input.description.slice(0, 200),
      })
      .onConflictDoNothing()
      .returning();
    if (!row) return null;
    try {
      return await this.postPoints(row);
    } catch (e) {
      this.logger.warn(`points ${row.id} pending: ${(e as Error).message}`);
      return row;
    }
  }

  /** Posts a pending points row (S37 earn, S38 redeem) and records the outcome. */
  async postPoints(row: PointsTxRow): Promise<PointsTxRow> {
    const value = BigInt(row.valueMinor);
    const points = BigInt(row.points);
    const entry: LedgerEntryInput =
      row.kind === 'earn'
        ? engagementTemplates.pointsEarned({ pointsTxId: row.id, userId: row.userId, points, valueMinor: value })
        : engagementTemplates.pointsRedeemed({ pointsTxId: row.id, userId: row.userId, points, valueMinor: value });
    let entryId: string;
    try {
      entryId = (await this.money.postEntry(entry)).entryId;
    } catch (e) {
      if (e instanceof DomainError) {
        await this.db
          .update(pointsTransactions)
          .set({ status: 'failed', completedAt: new Date() })
          .where(and(eq(pointsTransactions.id, row.id), eq(pointsTransactions.status, 'pending')));
        throw e;
      }
      throw e;
    }
    const [done] = await this.db
      .update(pointsTransactions)
      .set({ status: 'posted', entryId, completedAt: new Date() })
      .where(and(eq(pointsTransactions.id, row.id), eq(pointsTransactions.status, 'pending')))
      .returning();
    if (done) {
      if (row.kind === 'earn') this.metrics?.pointsEarned.inc(Number(points));
      else this.metrics?.pointsRedeemed.inc(Number(points));
      return done;
    }
    const [again] = await this.db.select().from(pointsTransactions).where(eq(pointsTransactions.id, row.id)).limit(1);
    return again;
  }

  /** The job's half: grants and points an outage left pending, posted again with their own keys. */
  async reconcile(now: Date, afterGrant: (exec: Executor, posted: RewardGrantRow, campaign: CampaignRow) => Promise<void>): Promise<number> {
    const cutoff = new Date(now.getTime() - RECONCILE_AFTER_MS);
    const grants = await this.db
      .select()
      .from(rewardGrants)
      .where(and(eq(rewardGrants.status, 'pending'), lt(rewardGrants.createdAt, cutoff)))
      .orderBy(rewardGrants.createdAt)
      .limit(50);
    const points = await this.db
      .select()
      .from(pointsTransactions)
      .where(and(inArray(pointsTransactions.status, ['pending']), lt(pointsTransactions.createdAt, cutoff)))
      .orderBy(pointsTransactions.createdAt)
      .limit(50);
    let done = 0;
    for (const g of grants) {
      try {
        if ((await this.payGrant(g, afterGrant)).status === 'posted') done++;
      } catch (e) {
        this.logger.warn(`grant ${g.id} still pending: ${(e as Error).message}`);
      }
    }
    for (const p of points) {
      try {
        if ((await this.postPoints(p)).status === 'posted') done++;
      } catch (e) {
        if (!(e instanceof DomainError)) this.logger.warn(`points ${p.id} still pending: ${(e as Error).message}`);
      }
    }
    return done;
  }
}
