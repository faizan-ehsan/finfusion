import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, limitedList } from '@finfusion/dto';
import { AGENT_ASSET, coa } from '@finfusion/ledger-kit';
import { billerCategory } from '@finfusion/events';
import { DB, type EngagementDb } from '../db/db.module.js';
import {
  CAMPAIGN_TRIGGERS,
  campaigns,
  missions,
  promoCodes,
  type CampaignKind,
  type CampaignRow,
  type CampaignStatus,
  type CampaignTrigger,
} from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { audit } from '../audit/audit.js';
import { toPaisa, toRupees } from '../common/money.js';
import { isUniqueViolation, isUuid, text } from '../common/query.js';
import { RewardsService } from './rewards.service.js';
import { normalisePromo } from './rewards.math.js';

/** The categories a bill can have — `billerCategory` in `@finfusion/events` — for a cashback rule's filter. */
const BILL_CATEGORIES: readonly string[] = billerCategory.options;

export interface CampaignView {
  id: string;
  code: string;
  name: string;
  description: string | null;
  kind: CampaignKind;
  status: CampaignStatus;
  trigger: CampaignTrigger | null;
  category: string | null;
  percent: number | null;
  maxPerGrant: string | null;
  perUserLimit: number | null;
  asset: 'PKR';
  budget: string;
  spent: string;
  remaining: string;
  startsAt: string | null;
  endsAt: string | null;
  createdBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
}

function view(c: CampaignRow): CampaignView {
  const budget = BigInt(c.budgetMinor);
  const spent = BigInt(c.spentMinor);
  return {
    id: c.id,
    code: c.code,
    name: c.name,
    description: c.description,
    kind: c.kind,
    status: c.status,
    trigger: c.trigger,
    category: c.category,
    percent: c.percentBps !== null ? c.percentBps / 100 : null,
    maxPerGrant: c.maxPerGrantMinor ? toRupees(c.maxPerGrantMinor) : null,
    perUserLimit: c.perUserLimit,
    asset: 'PKR',
    budget: toRupees(budget),
    spent: toRupees(spent),
    remaining: toRupees(budget - spent),
    startsAt: c.startsAt?.toISOString() ?? null,
    endsAt: c.endsAt?.toISOString() ?? null,
    createdBy: c.createdBy,
    approvedBy: c.approvedBy,
    approvedAt: c.approvedAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
  };
}

/**
 * The platform's side of rewards (admin #52 Campaign manager, #54 Rewards &
 * points ops). A campaign is written as a draft, sent for approval, and goes
 * live only when **someone else** approves it (four eyes — the database
 * refuses an approver who is the author). Its budget is a ceiling the grants
 * cannot pass; paused and ended campaigns pay nothing.
 */
@Injectable()
export class CampaignsService {
  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly money: MoneyClient,
    private readonly rewards: RewardsService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private async row(id: string): Promise<CampaignRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Campaign not found');
    const [c] = await this.db.select().from(campaigns).where(eq(campaigns.id, id)).limit(1);
    if (!c) throw new DomainError(ErrorCode.NOT_FOUND, 'Campaign not found');
    return c;
  }

  async list(q: { status?: string; kind?: string }) {
    const rows = await this.db
      .select()
      .from(campaigns)
      .where(
        and(
          q.status ? eq(campaigns.status, q.status as CampaignStatus) : undefined,
          q.kind ? eq(campaigns.kind, q.kind as CampaignKind) : undefined,
        ),
      )
      .orderBy(desc(campaigns.createdAt))
      .limit(201);
    const page = limitedList(rows, 200);
    return { data: page.data.map(view), meta: page.meta };
  }

  async detail(id: string) {
    const c = await this.row(id);
    const [stats] = (await this.db.execute(sql`
      SELECT count(*) FILTER (WHERE status = 'posted')::int AS paid,
             count(DISTINCT user_id) FILTER (WHERE status = 'posted')::int AS people,
             count(*) FILTER (WHERE status = 'pending')::int AS pending
      FROM engagement.reward_grants WHERE campaign_id = ${c.id}::uuid
    `)) as unknown as Array<{ paid: number; people: number; pending: number }>;
    // The campaign's own ledger account: what it has really paid, beside what it has reserved.
    const ledgerSpent = await this.money
      .balance(coa.rewards(c.code, AGENT_ASSET).code)
      .then((v) => toRupees(-v))
      .catch(() => null);
    return { campaign: view(c), stats: { ...stats, ledgerSpent }, recent: await this.rewards.recentGrantsOfCampaign(c.id) };
  }

  /** `POST /admin/campaigns` — a draft. Only cashback and promo campaigns are written by hand; referral and missions are the platform's. */
  async create(actor: string, input: Record<string, unknown>) {
    const kind = input.kind;
    if (kind !== 'cashback' && kind !== 'promo') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'kind must be cashback or promo', [{ field: 'kind', issue: 'malformed' }]);
    }
    const code = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';
    if (!/^[A-Z][A-Z0-9_]{1,39}$/.test(code)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'code must be 2–40 capital letters, digits or _', [{ field: 'code', issue: 'malformed' }]);
    }
    const fields = this.fields(kind, input);
    try {
      const [row] = await this.db
        .insert(campaigns)
        .values({ code, kind, status: 'draft', createdBy: actor, ...fields, name: fields.name! })
        .returning();
      await audit(this.db, { kind: 'campaign', id: row.id }, { kind: 'reviewer', id: actor }, 'campaign.created', { code });
      return view(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, `A campaign called ${code} already exists.`, [{ field: 'code', issue: 'taken' }]);
      throw e;
    }
  }

  /** `PATCH /admin/campaigns/:id` — only a draft is edited; a live campaign is paused and replaced. */
  async update(actor: string, id: string, input: Record<string, unknown>) {
    const c = await this.row(id);
    if (c.status !== 'draft') throw new DomainError(ErrorCode.CONFLICT, 'Only a draft can be edited.', [{ issue: `campaign_${c.status}` }]);
    const fields = this.fields(c.kind as 'cashback' | 'promo', { ...view(c), ...input, budget: input.budget ?? toRupees(c.budgetMinor) }, true);
    const [row] = await this.db.update(campaigns).set({ ...fields, updatedAt: new Date() }).where(eq(campaigns.id, c.id)).returning();
    await audit(this.db, { kind: 'campaign', id: c.id }, { kind: 'reviewer', id: actor }, 'campaign.updated', { fields: Object.keys(input) });
    return view(row);
  }

  private fields(kind: 'cashback' | 'promo', input: Record<string, unknown>, editing = false) {
    const name = text(input.name, 'name', 80, { min: 3, optional: editing });
    const description = text(input.description, 'description', 300, { optional: true });
    const budget = toPaisa(input.budget, 'budget');
    if (budget <= 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'budget must be more than zero', [{ field: 'budget', issue: 'too_small' }]);
    const startsAt = date(input.startsAt, 'startsAt');
    const endsAt = date(input.endsAt, 'endsAt');
    if (startsAt && endsAt && endsAt <= startsAt) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'endsAt must be after startsAt', [{ field: 'endsAt', issue: 'before_start' }]);
    }
    const base = { ...(name ? { name } : {}), description, budgetMinor: budget.toString(), startsAt, endsAt };
    if (kind === 'promo') return base;
    const trigger = input.trigger as CampaignTrigger;
    if (!(CAMPAIGN_TRIGGERS as readonly string[]).includes(trigger)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'trigger must be bill_paid, topup or merchant_payment', [{ field: 'trigger', issue: 'malformed' }]);
    }
    const category = typeof input.category === 'string' && input.category !== '' ? input.category : null;
    if (input.category !== undefined && input.category !== null && typeof input.category !== 'string') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'category must be text', [{ field: 'category', issue: 'malformed' }]);
    }
    if (category && (trigger !== 'bill_paid' || !BILL_CATEGORIES.includes(category))) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'category is a bill category, for a bill_paid campaign', [{ field: 'category', issue: 'malformed' }]);
    }
    const percent = Number(input.percent);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100 || Math.round(percent * 100) !== percent * 100) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'percent must be more than 0 and at most 100, to two decimals', [{ field: 'percent', issue: 'malformed' }]);
    }
    const cap = toPaisa(input.maxPerGrant, 'maxPerGrant');
    if (cap <= 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'maxPerGrant must be more than zero', [{ field: 'maxPerGrant', issue: 'too_small' }]);
    const perUser = input.perUserLimit === undefined || input.perUserLimit === null || input.perUserLimit === '' ? null : Number(input.perUserLimit);
    if (perUser !== null && (!Number.isInteger(perUser) || perUser <= 0)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'perUserLimit must be a whole number above zero', [{ field: 'perUserLimit', issue: 'malformed' }]);
    }
    return { ...base, trigger, category, percentBps: Math.round(percent * 100), maxPerGrantMinor: cap.toString(), perUserLimit: perUser };
  }

  async submit(actor: string, id: string) {
    const c = await this.row(id);
    if (c.status !== 'draft') throw new DomainError(ErrorCode.CONFLICT, 'Only a draft can be sent for approval.', [{ issue: `campaign_${c.status}` }]);
    return this.move(actor, c, 'pending_approval', 'campaign.submitted', { submittedAt: new Date() });
  }

  /** Four eyes: the approver did not write it. */
  async approve(actor: string, id: string) {
    const c = await this.row(id);
    if (c.status !== 'pending_approval') throw new DomainError(ErrorCode.CONFLICT, 'Only a campaign waiting for approval can be approved.', [{ issue: `campaign_${c.status}` }]);
    if (c.createdBy === actor) throw new DomainError(ErrorCode.FORBIDDEN, 'Someone else must approve a campaign you wrote.', [{ issue: 'own_campaign' }]);
    return this.move(actor, c, 'active', 'campaign.approved', { approvedBy: actor, approvedAt: new Date(), startsAt: c.startsAt ?? new Date() });
  }

  async reject(actor: string, id: string) {
    const c = await this.row(id);
    if (c.status !== 'pending_approval') throw new DomainError(ErrorCode.CONFLICT, 'Only a campaign waiting for approval can be sent back.', [{ issue: `campaign_${c.status}` }]);
    return this.move(actor, c, 'draft', 'campaign.returned', {});
  }

  async pause(actor: string, id: string) {
    const c = await this.row(id);
    if (c.status !== 'active') throw new DomainError(ErrorCode.CONFLICT, 'Only an active campaign can be paused.', [{ issue: `campaign_${c.status}` }]);
    return this.move(actor, c, 'paused', 'campaign.paused', {});
  }

  async resume(actor: string, id: string) {
    const c = await this.row(id);
    if (c.status !== 'paused') throw new DomainError(ErrorCode.CONFLICT, 'Only a paused campaign can be resumed.', [{ issue: `campaign_${c.status}` }]);
    if (BigInt(c.spentMinor) >= BigInt(c.budgetMinor)) throw new DomainError(ErrorCode.CONFLICT, 'Its budget is spent.', [{ issue: 'budget_spent' }]);
    return this.move(actor, c, 'active', 'campaign.resumed', {});
  }

  async end(actor: string, id: string) {
    const c = await this.row(id);
    if (c.status === 'ended') throw new DomainError(ErrorCode.CONFLICT, 'It has already ended.', [{ issue: 'campaign_ended' }]);
    return this.move(actor, c, 'ended', 'campaign.ended', { endsAt: c.endsAt && c.endsAt < new Date() ? c.endsAt : new Date() });
  }

  private async move(actor: string, c: CampaignRow, to: CampaignStatus, action: string, extra: Partial<CampaignRow>) {
    const row = await this.db.transaction(async (tx) => {
      const [r] = await tx
        .update(campaigns)
        .set({ status: to, ...extra, updatedAt: new Date() })
        .where(and(eq(campaigns.id, c.id), eq(campaigns.status, c.status)))
        .returning();
      if (!r) throw new DomainError(ErrorCode.CONFLICT, 'The campaign changed while you were looking at it. Reload.', [{ issue: 'stale' }]);
      await audit(tx, { kind: 'campaign', id: c.id }, { kind: 'reviewer', id: actor }, action, { from: c.status, to });
      return r;
    });
    return view(row);
  }

  // --- Promo codes (admin #54) ------------------------------------------------------

  async createPromo(actor: string, input: Record<string, unknown>) {
    const code = normalisePromo(input.code);
    if (!code) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'code must be 4–20 letters or digits', [{ field: 'code', issue: 'malformed' }]);
    if (typeof input.campaignId !== 'string') throw new DomainError(ErrorCode.VALIDATION_ERROR, 'campaignId is required', [{ field: 'campaignId', issue: 'required' }]);
    const c = await this.row(input.campaignId);
    if (c.kind !== 'promo') throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A promo code belongs to a promo campaign', [{ field: 'campaignId', issue: 'not_promo' }]);
    const reward = toPaisa(input.reward, 'reward');
    if (reward <= 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'reward must be more than zero', [{ field: 'reward', issue: 'too_small' }]);
    const max = Number(input.maxRedemptions);
    if (!Number.isInteger(max) || max <= 0 || max > 1_000_000) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'maxRedemptions must be 1–1,000,000', [{ field: 'maxRedemptions', issue: 'malformed' }]);
    }
    const expiresAt = date(input.expiresAt, 'expiresAt');
    if (!expiresAt || expiresAt <= new Date()) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'expiresAt must be in the future', [{ field: 'expiresAt', issue: 'malformed' }]);
    }
    try {
      const [row] = await this.db
        .insert(promoCodes)
        .values({
          campaignId: c.id,
          code,
          description: text(input.description, 'description', 200, { optional: true }),
          rewardMinor: reward.toString(),
          maxRedemptions: max,
          expiresAt,
          createdBy: actor,
        })
        .returning();
      await audit(this.db, { kind: 'campaign', id: c.id }, { kind: 'reviewer', id: actor }, 'promo.created', { code });
      return promoView(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, `The code ${code} already exists.`, [{ field: 'code', issue: 'taken' }]);
      throw e;
    }
  }

  async setPromoStatus(actor: string, id: string, status: 'active' | 'disabled') {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Promo code not found');
    const [row] = await this.db.update(promoCodes).set({ status }).where(eq(promoCodes.id, id)).returning();
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Promo code not found');
    await audit(this.db, { kind: 'campaign', id: row.campaignId }, { kind: 'reviewer', id: actor }, `promo.${status}`, { code: row.code });
    return promoView(row);
  }

  /**
   * `GET /admin/rewards` — points liability reconciled (the ledger's one
   * balance against every person's points), spend by campaign, missions and
   * promo codes.
   */
  async overview() {
    const [pts] = (await this.db.execute(sql`
      SELECT coalesce(sum(value_minor) FILTER (WHERE kind = 'earn' AND status = 'posted'), 0)::text AS earned,
             coalesce(sum(value_minor) FILTER (WHERE kind = 'redeem' AND status = 'posted'), 0)::text AS redeemed,
             coalesce(sum(points) FILTER (WHERE kind = 'earn' AND status = 'posted'), 0)::bigint AS points_earned,
             coalesce(sum(points) FILTER (WHERE kind = 'redeem' AND status = 'posted'), 0)::bigint AS points_redeemed,
             count(DISTINCT user_id)::int AS holders
      FROM engagement.points_transactions
    `)) as unknown as Array<{ earned: string; redeemed: string; points_earned: string; points_redeemed: string; holders: number }>;
    const expected = BigInt(pts.earned) - BigInt(pts.redeemed);
    const ledger: bigint | null = await this.money.balance(coa.loyaltyPoints(AGENT_ASSET).code).catch(() => null);
    const all = await this.db.select().from(campaigns).orderBy(desc(campaigns.createdAt));
    const claims = (await this.db.execute(sql`
      SELECT mission_code, count(*)::int AS n FROM engagement.mission_claims GROUP BY mission_code
    `)) as unknown as Array<{ mission_code: string; n: number }>;
    const ms = await this.db.select().from(missions).orderBy(missions.sort);
    const promos = await this.db.select().from(promoCodes).orderBy(desc(promoCodes.createdAt)).limit(100);
    return {
      asset: 'PKR' as const,
      points: {
        outstandingPoints: Number(pts.points_earned) - Number(pts.points_redeemed),
        pointsEarned: Number(pts.points_earned),
        pointsRedeemed: Number(pts.points_redeemed),
        holders: pts.holders,
        liability: toRupees(expected),
        ledger: ledger === null ? null : toRupees(ledger),
        matches: ledger === null ? null : ledger === expected,
      },
      campaigns: all.map(view),
      missions: ms.map((m) => ({
        code: m.code,
        title: m.title,
        metric: m.metric,
        target: m.target,
        period: m.period,
        reward: m.rewardPoints > 0 ? `${m.rewardPoints} points` : `Rs ${toRupees(m.rewardMinor)}`,
        active: m.active,
        claims: claims.find((c) => c.mission_code === m.code)?.n ?? 0,
      })),
      promoCodes: promos.map(promoView),
    };
  }
}

function promoView(p: typeof promoCodes.$inferSelect) {
  return {
    id: p.id,
    campaignId: p.campaignId,
    code: p.code,
    description: p.description,
    reward: toRupees(p.rewardMinor),
    maxRedemptions: p.maxRedemptions,
    redeemed: p.redeemedCount,
    expiresAt: p.expiresAt.toISOString(),
    status: p.status,
    createdAt: p.createdAt.toISOString(),
  };
}

function date(raw: unknown, field: string): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' && !(raw instanceof Date)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a date`, [{ field, issue: 'malformed' }]);
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a date`, [{ field, issue: 'malformed' }]);
  return d;
}

