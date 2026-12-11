import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, limitedList, wholeList } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { DB, type EngagementDb } from '../db/db.module.js';
import {
  campaigns,
  missionClaims,
  missions,
  promoAttempts,
  promoCodes,
  promoRedemptions,
  referralCodes,
  referrals,
  type CampaignRow,
  type MissionRow,
  type RewardEventRow,
  type RewardGrantRow,
} from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import { loadEngagementEnv } from '../config/env.js';
import { KycClient, tierAtLeast } from '../clients/kyc.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { enqueueEvent } from '../events/outbox.js';
import { toRupees } from '../common/money.js';
import { isUniqueViolation } from '../common/query.js';
import { maskName } from '../agents/views.js';
import { RewardLedger } from './reward-ledger.js';
import { RewardsService, grantView, pointsView } from './rewards.service.js';
import { newReferralCode, normalisePromo, pktWeek, previousWeek, referralInviterReward, referralTiers } from './rewards.math.js';

/**
 * The three programmes that need more than an event to pay (M07, P7.3):
 *
 * - **Referrals** (web #59, mobile #46) — a code per person; a friend who
 *   applies it, verifies (KYC tier 1) and makes a first payment of Rs 500 or
 *   more earns the inviter Rs 200 / 300 / 500 by how many friends came before,
 *   and themselves Rs 100 (ADR-019 §2).
 * - **Promo codes** (web #60) — with abuse limits: verified customers only,
 *   once per code per person, three codes in thirty days, five wrong guesses an
 *   hour, and each code's own cap and expiry.
 * - **Missions** (web #58, mobile #45) — counted from the same stored events,
 *   claimed by the person for points or a cash prize; weekly ones reset on a
 *   Pakistan Monday and keep a streak.
 */
@Injectable()
export class ProgramsService implements OnModuleInit {
  private readonly logger = new Logger(ProgramsService.name);
  private readonly env = loadEngagementEnv();

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly ledger: RewardLedger,
    private readonly rewards: RewardsService,
    private readonly kyc: KycClient,
    private readonly profile: ProfileClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  onModuleInit(): void {
    this.rewards.onEvent((e) => this.qualifyReferral(e));
  }

  private async campaign(code: string): Promise<CampaignRow> {
    const [c] = await this.db.select().from(campaigns).where(eq(campaigns.code, code)).limit(1);
    if (!c) throw new DomainError(ErrorCode.SERVICE_UNAVAILABLE, `The ${code} programme is not set up.`);
    return c;
  }

  // --- Referrals -------------------------------------------------------------------

  async codeOf(userId: string): Promise<string> {
    const [mine] = await this.db.select().from(referralCodes).where(eq(referralCodes.userId, userId)).limit(1);
    if (mine) return mine.code;
    for (let i = 0; i < 8; i++) {
      try {
        const [row] = await this.db.insert(referralCodes).values({ userId, code: newReferralCode() }).onConflictDoNothing({ target: referralCodes.userId }).returning();
        if (row) return row.code;
        const [again] = await this.db.select().from(referralCodes).where(eq(referralCodes.userId, userId)).limit(1);
        if (again) return again.code;
      } catch (e) {
        if (!isUniqueViolation(e)) throw e; // a code collision: draw again
      }
    }
    throw new DomainError(ErrorCode.SERVICE_UNAVAILABLE, 'Could not make a referral code. Try again.');
  }

  /** `GET /referrals` — your code and link, the tiers, what you earned, and who you invited. */
  async overview(userId: string) {
    const code = await this.codeOf(userId);
    const mine = await this.db.select().from(referrals).where(eq(referrals.inviterUserId, userId)).orderBy(desc(referrals.createdAt)).limit(100);
    const rewarded = mine.filter((r) => r.status === 'rewarded').length;
    const [{ earned }] = (await this.db.execute(sql`
      SELECT coalesce(sum(amount_minor), 0)::text AS earned FROM engagement.reward_grants
      WHERE user_id = ${userId}::uuid AND kind = 'referral_inviter' AND status = 'posted'
    `)) as unknown as Array<{ earned: string }>;
    const names = mine.length ? await this.profile.displayNames(mine.map((r) => r.inviteeUserId)) : {};
    const [joined] = await this.db.select().from(referrals).where(eq(referrals.inviteeUserId, userId)).limit(1);
    const tiers = this.env.REFERRAL_INVITER_TIERS_MINOR;
    return {
      code,
      link: `${this.env.WEB_URL}/signup?ref=${code}`,
      asset: 'PKR' as const,
      tiers: referralTiers(tiers).map((t) => ({ from: t.from, to: t.to, amount: toRupees(t.amountMinor) })),
      rewardedCount: rewarded,
      pendingCount: mine.length - rewarded,
      nextReward: toRupees(referralInviterReward(rewarded, tiers)),
      friendReward: toRupees(BigInt(this.env.REFERRAL_INVITEE_MINOR)),
      qualifyingPayment: toRupees(BigInt(this.env.REFERRAL_QUALIFYING_MINOR)),
      earned: toRupees(earned),
      invited: mine.map((r) => ({
        id: r.id,
        name: maskName(names[r.inviteeUserId]),
        status: r.status,
        joinedAt: r.createdAt.toISOString(),
        qualifiedAt: r.qualifiedAt?.toISOString() ?? null,
      })),
      /** If you joined with someone's code. */
      referredBy: joined ? { status: joined.status, code: joined.code } : null,
    };
  }

  /**
   * `POST /referrals/apply` — a new customer enters a friend's code. Only once,
   * only before their first payment (a code entered after it would be a reward
   * for nothing), never your own, and never the person you invited.
   */
  async apply(userId: string, codeRaw: unknown) {
    const code = typeof codeRaw === 'string' ? codeRaw.trim().toUpperCase() : '';
    if (!/^FF[A-Z0-9]{6}$/.test(code)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A referral code is FF and six letters or digits.', [{ field: 'code', issue: 'malformed' }]);
    }
    const [owner] = await this.db.select().from(referralCodes).where(eq(referralCodes.code, code)).limit(1);
    if (!owner) throw new DomainError(ErrorCode.NOT_FOUND, 'No one has that referral code.', [{ field: 'code', issue: 'unknown_code' }]);
    if (owner.userId === userId) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'That is your own code.', [{ field: 'code', issue: 'own_code' }]);
    const [already] = await this.db.select().from(referrals).where(eq(referrals.inviteeUserId, userId)).limit(1);
    if (already) throw new DomainError(ErrorCode.CONFLICT, 'You have already used a referral code.', [{ issue: 'already_referred' }]);
    const [circle] = await this.db
      .select()
      .from(referrals)
      .where(and(eq(referrals.inviterUserId, userId), eq(referrals.inviteeUserId, owner.userId)))
      .limit(1);
    if (circle) throw new DomainError(ErrorCode.CONFLICT, 'You invited this person; they cannot invite you back.', [{ issue: 'circular' }]);
    const [paid] = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM engagement.reward_events WHERE user_id = ${userId}::uuid
    `)) as unknown as Array<{ n: number }>;
    if ((paid?.n ?? 0) > 0) {
      throw new DomainError(ErrorCode.CONFLICT, 'A referral code is for new customers, before their first payment.', [{ issue: 'too_late' }]);
    }
    try {
      const [row] = await this.db.insert(referrals).values({ inviterUserId: owner.userId, inviteeUserId: userId, code }).returning();
      return { id: row.id, status: row.status, code };
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError(ErrorCode.CONFLICT, 'You have already used a referral code.', [{ issue: 'already_referred' }]);
      throw e;
    }
  }

  /**
   * An event's part in a referral: the invitee's first PKR payment of Rs 500 or
   * more, once they are verified. A smaller one, or one before KYC, leaves the
   * referral waiting for the next.
   */
  async qualifyReferral(event: RewardEventRow): Promise<void> {
    if (event.asset !== 'PKR' || BigInt(event.amountMinor) < BigInt(this.env.REFERRAL_QUALIFYING_MINOR)) return;
    const [ref] = await this.db
      .select()
      .from(referrals)
      .where(and(eq(referrals.inviteeUserId, event.userId), eq(referrals.status, 'pending')))
      .limit(1);
    if (!ref) return;
    if (!tierAtLeast(await this.kyc.tierOf(event.userId), 'tier1')) return;
    const program = await this.campaign('REFERRAL');
    const won = await this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(referrals)
        .set({ status: 'rewarded', qualifiedAt: new Date(), qualifyingEvent: event.eventId })
        .where(and(eq(referrals.id, ref.id), eq(referrals.status, 'pending')))
        .returning();
      if (!claimed) return null;
      const [{ n }] = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM engagement.referrals
        WHERE inviter_user_id = ${ref.inviterUserId}::uuid AND status = 'rewarded' AND id <> ${ref.id}::uuid
      `)) as unknown as Array<{ n: number }>;
      return { rewardedBefore: n };
    });
    if (!won) return;
    const inviterAmount = referralInviterReward(won.rewardedBefore, this.env.REFERRAL_INVITER_TIERS_MINOR);
    const inviteeAmount = BigInt(this.env.REFERRAL_INVITEE_MINOR);
    const inviter = await this.ledger.reserve({
      campaign: program,
      userId: ref.inviterUserId,
      kind: 'referral_inviter',
      sourceKind: 'referral',
      sourceId: ref.id,
      amountMinor: inviterAmount,
      description: `A friend joined with your code (#${won.rewardedBefore + 1})`,
    });
    const invitee = await this.ledger.reserve({
      campaign: program,
      userId: ref.inviteeUserId,
      kind: 'referral_invitee',
      sourceKind: 'referral',
      sourceId: ref.id,
      amountMinor: inviteeAmount,
      description: 'Welcome bonus for joining with a friend’s code',
    });
    if (!inviter || !invitee) {
      this.logger.warn(`referral ${ref.id} qualified but the REFERRAL budget could not cover it`);
    }
    if (invitee) await this.ledger.payGrant(invitee);
    if (inviter) await this.ledger.payGrant(inviter, (exec, posted) => this.referralEvent(exec, posted, ref.id, ref.inviteeUserId, inviteeAmount));
  }

  /** `referral.completed`, written when the inviter's grant posts — by the request path or the job. */
  async referralEvent(exec: Executor, posted: RewardGrantRow, referralId: string, inviteeUserId: string, inviteeAmount: bigint): Promise<void> {
    await enqueueEvent(exec, Topics.referral.completed, referralId, {
      referralId,
      inviterUserId: posted.userId,
      inviteeUserId,
      asset: 'PKR',
      inviterAmount: toRupees(posted.amountMinor),
      inviteeAmount: toRupees(inviteeAmount),
      entryId: posted.entryId!,
    });
  }

  /** The job's `after` for a reconciled grant: a referral's event, if it was the inviter's. */
  async afterReconciledGrant(exec: Executor, posted: RewardGrantRow): Promise<void> {
    if (posted.kind !== 'referral_inviter') return;
    const [ref] = await this.db.select().from(referrals).where(eq(referrals.id, posted.sourceId)).limit(1);
    if (ref) await this.referralEvent(exec, posted, ref.id, ref.inviteeUserId, BigInt(this.env.REFERRAL_INVITEE_MINOR));
  }

  // --- Promo codes ----------------------------------------------------------------

  /** `POST /promo/redeem` — a code for a fixed reward, inside every abuse limit. */
  async redeemPromo(userId: string, codeRaw: unknown) {
    const since = new Date(Date.now() - 3_600_000);
    const [{ wrong }] = (await this.db.execute(sql`
      SELECT count(*)::int AS wrong FROM engagement.promo_attempts WHERE user_id = ${userId}::uuid AND created_at >= ${since.toISOString()}::timestamptz
    `)) as unknown as Array<{ wrong: number }>;
    if (wrong >= this.env.PROMO_MAX_WRONG_PER_HOUR) {
      throw new DomainError(ErrorCode.RATE_LIMITED, 'Too many wrong codes. Try again in an hour.', [{ field: 'code', issue: 'too_many_attempts' }]);
    }
    const code = normalisePromo(codeRaw);
    const [promo] = code ? await this.db.select().from(promoCodes).where(eq(promoCodes.code, code)).limit(1) : [];
    const refuse = async (issue: string, message: string, codeKind = ErrorCode.VALIDATION_ERROR): Promise<never> => {
      await this.db.insert(promoAttempts).values({ userId, code: (code ?? (typeof codeRaw === 'string' ? codeRaw : '')).slice(0, 40) });
      throw new DomainError(codeKind, message, [{ field: 'code', issue }]);
    };
    if (!promo || promo.status !== 'active') return refuse('invalid_code', 'That promo code is not valid.');
    if (promo.expiresAt <= new Date()) return refuse('expired', 'That promo code has expired.');
    if (!tierAtLeast(await this.kyc.tierOf(userId), 'tier1')) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Verify your identity (KYC) to use promo codes.', [{ issue: 'kyc_required' }]);
    }
    const [{ recent }] = (await this.db.execute(sql`
      SELECT count(*)::int AS recent FROM engagement.promo_redemptions
      WHERE user_id = ${userId}::uuid AND created_at >= ${new Date(Date.now() - 30 * 86_400_000).toISOString()}::timestamptz
    `)) as unknown as Array<{ recent: number }>;
    if (recent >= this.env.PROMO_MAX_PER_30_DAYS) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, `You can use ${this.env.PROMO_MAX_PER_30_DAYS} promo codes in 30 days.`, [{ field: 'code', issue: 'promo_limit' }]);
    }
    const [campaign] = await this.db.select().from(campaigns).where(eq(campaigns.id, promo.campaignId)).limit(1);
    const redemption = await this.db.transaction(async (tx) => {
      const [locked] = (await tx.execute(sql`
        SELECT redeemed_count, max_redemptions FROM engagement.promo_codes WHERE id = ${promo.id}::uuid FOR UPDATE
      `)) as unknown as Array<{ redeemed_count: number; max_redemptions: number }>;
      if (!locked || locked.redeemed_count >= locked.max_redemptions) {
        throw new DomainError(ErrorCode.CONFLICT, 'That promo code has been used up.', [{ field: 'code', issue: 'promo_exhausted' }]);
      }
      const [row] = await tx.insert(promoRedemptions).values({ promoId: promo.id, userId }).onConflictDoNothing().returning();
      if (!row) throw new DomainError(ErrorCode.CONFLICT, 'You have already used this code.', [{ field: 'code', issue: 'already_redeemed' }]);
      await tx.update(promoCodes).set({ redeemedCount: sql`${promoCodes.redeemedCount} + 1` }).where(eq(promoCodes.id, promo.id));
      return row;
    });
    const grant = await this.ledger.grant({
      campaign: campaign,
      userId,
      kind: 'promo',
      sourceKind: 'promo',
      sourceId: redemption.id,
      amountMinor: BigInt(promo.rewardMinor),
      description: `Promo ${promo.code}`,
    });
    if (!grant) {
      // The campaign could not pay (ended, or its budget is spent): undo the redemption so the code is not burnt.
      await this.db.transaction(async (tx) => {
        await tx.delete(promoRedemptions).where(eq(promoRedemptions.id, redemption.id));
        await tx.update(promoCodes).set({ redeemedCount: sql`${promoCodes.redeemedCount} - 1` }).where(eq(promoCodes.id, promo.id));
      });
      throw new DomainError(ErrorCode.CONFLICT, 'This promotion has ended.', [{ field: 'code', issue: 'promo_exhausted' }]);
    }
    return { code: promo.code, ...grantView(grant, { code: campaign.code, name: campaign.name }) };
  }

  /** `GET /promo/history` — your redeemed codes. */
  async promoHistory(userId: string) {
    const rows = (await this.db.execute(sql`
      SELECT g.id, g.amount_minor::text AS amount, g.status, g.created_at, p.code, p.description
      FROM engagement.promo_redemptions r
      JOIN engagement.promo_codes p ON p.id = r.promo_id
      LEFT JOIN engagement.reward_grants g ON g.source_kind = 'promo' AND g.source_id = r.id
      WHERE r.user_id = ${userId}::uuid ORDER BY r.created_at DESC LIMIT 51
    `)) as unknown as Array<{ id: string | null; amount: string | null; status: string | null; created_at: Date | string; code: string; description: string | null }>;
    const page = limitedList(rows, 50);
    return {
      data: page.data.map((r) => ({
        code: r.code,
        description: r.description,
        amount: r.amount ? toRupees(r.amount) : null,
        status: r.status ?? 'pending',
        redeemedAt: new Date(r.created_at).toISOString(),
      })),
      meta: page.meta,
    };
  }

  // --- Missions --------------------------------------------------------------------

  private async progressOf(userId: string, m: MissionRow, since: Date | null): Promise<number> {
    const from = since?.toISOString() ?? null;
    if (m.metric === 'cash_in') {
      const [r] = (await this.db.execute(sql`
        SELECT count(*)::int AS n FROM engagement.agent_transactions
        WHERE customer_user_id = ${userId}::uuid AND kind = 'cash_in' AND status = 'posted'
          AND (${from}::timestamptz IS NULL OR completed_at >= ${from}::timestamptz)
      `)) as unknown as Array<{ n: number }>;
      return r?.n ?? 0;
    }
    const [r] = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM engagement.reward_events
      WHERE user_id = ${userId}::uuid AND metric = ${m.metric}
        AND (${from}::timestamptz IS NULL OR occurred_at >= ${from}::timestamptz)
    `)) as unknown as Array<{ n: number }>;
    return r?.n ?? 0;
  }

  /** `GET /missions` — every live mission with your progress, whether it is claimable, and a weekly streak. */
  async missions(userId: string, now = new Date()) {
    const list = await this.db.select().from(missions).where(eq(missions.active, true)).orderBy(asc(missions.sort));
    const claims = await this.db.select().from(missionClaims).where(eq(missionClaims.userId, userId));
    const week = pktWeek(now);
    const data = [];
    for (const m of list) {
      const periodKey = m.period === 'week' ? week.key : 'once';
      const progress = await this.progressOf(userId, m, m.period === 'week' ? week.start : null);
      const claimed = claims.some((c) => c.missionCode === m.code && c.periodKey === periodKey);
      let streak = 0;
      if (m.period === 'week') {
        // Consecutive claimed weeks, counting back from this week (or last, if this one is not claimed yet).
        let w = claimed ? week : previousWeek(week.start);
        while (claims.some((c) => c.missionCode === m.code && c.periodKey === w.key)) {
          streak++;
          w = previousWeek(w.start);
        }
      }
      data.push({
        code: m.code,
        title: m.title,
        description: m.description,
        metric: m.metric,
        period: m.period,
        periodKey,
        target: m.target,
        progress: Math.min(progress, m.target),
        complete: progress >= m.target,
        claimed,
        claimable: progress >= m.target && !claimed,
        reward: missionReward(m.rewardPoints, m.rewardMinor),
        streak,
        resetsAt: m.period === 'week' ? new Date(week.start.getTime() + 7 * 86_400_000).toISOString() : null,
      });
    }
    // Every live mission, so "no more" is a fact (doc 12 §4).
    return wholeList(data);
  }

  /** `POST /missions/:code/claim` — the prize, once per mission (per week for a weekly one). */
  async claim(userId: string, code: string, now = new Date()) {
    const [m] = await this.db.select().from(missions).where(and(eq(missions.code, code), eq(missions.active, true))).limit(1);
    if (!m) throw new DomainError(ErrorCode.NOT_FOUND, 'Mission not found');
    const week = pktWeek(now);
    const periodKey = m.period === 'week' ? week.key : 'once';
    const progress = await this.progressOf(userId, m, m.period === 'week' ? week.start : null);
    if (progress < m.target) {
      throw new DomainError(ErrorCode.CONFLICT, `Not done yet: ${progress} of ${m.target}.`, [{ issue: 'not_complete' }]);
    }
    const [claim] = await this.db.insert(missionClaims).values({ missionCode: m.code, userId, periodKey }).onConflictDoNothing().returning();
    if (!claim) throw new DomainError(ErrorCode.CONFLICT, 'You already claimed this one.', [{ issue: 'already_claimed' }]);
    if (m.rewardPoints > 0) {
      const points = BigInt(m.rewardPoints);
      const row = await this.ledger.earnPoints({
        userId,
        points,
        valueMinor: points * BigInt(this.env.POINT_VALUE_MINOR),
        sourceKind: 'mission',
        sourceId: claim.id,
        description: `Mission: ${m.title}`,
      });
      return { mission: m.code, periodKey, points: row ? pointsView(row) : null, grant: null };
    }
    const program = await this.campaign('MISSIONS');
    const grant = await this.ledger.grant({
      campaign: program,
      userId,
      kind: 'mission',
      sourceKind: 'mission',
      sourceId: claim.id,
      amountMinor: BigInt(m.rewardMinor),
      description: `Mission: ${m.title}`,
    });
    if (!grant) {
      await this.db.delete(missionClaims).where(eq(missionClaims.id, claim.id));
      throw new DomainError(ErrorCode.CONFLICT, 'Mission prizes are paused right now.', [{ issue: 'program_unavailable' }]);
    }
    return { mission: m.code, periodKey, points: null, grant: grantView(grant, { code: program.code, name: program.name }) };
  }
}

/** A mission's reward: points or cash, the other one null — one shape, so a client reads both the same way. */
function missionReward(points: number, minor: bigint | string | number): { kind: 'points' | 'cash'; points: number | null; amount: string | null } {
  return points > 0 ? { kind: 'points', points, amount: null } : { kind: 'cash', points: null, amount: toRupees(BigInt(minor)) };
}
