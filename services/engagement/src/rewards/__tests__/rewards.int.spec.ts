import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { buildEvent, Topics } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { KycClient } from '../../clients/kyc.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RewardLedger } from '../reward-ledger.js';
import { RewardsService } from '../rewards.service.js';
import { ProgramsService } from '../programs.service.js';
import { CampaignsService } from '../campaigns.service.js';
import { campaigns, missions, outbox, rewardGrants } from '../../db/schema.js';
import {
  balanceOf,
  closeEngagementDb,
  engagementDb,
  engagementMetrics,
  newId,
  startFakeKyc,
  startFakeMoney,
  startFakeProfile,
  type EngagementHandleDb,
  type FakeKyc,
  type FakeMoney,
  type FakeProfile,
} from '../../__tests__/integration/harness.js';

/**
 * Rewards against real Postgres (P7.3): cashback with its cap and budget,
 * points earned and redeemed, referrals and their tiers, promo codes inside
 * every abuse limit, missions and streaks, the campaign manager's four eyes,
 * and an outage between a grant and the ledger.
 *
 * The seeded programmes (BILLS10 and friends) live in this test database for
 * every run, so the tests make their own campaigns and pause the seeded
 * cashback — a budget spent by yesterday's run must not change today's answer.
 */

let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let db: EngagementHandleDb;
let ledger: RewardLedger;
let rewards: RewardsService;
let programs: ProgramsService;
let admin: CampaignsService;

beforeAll(async () => {
  [money, kyc, profile] = await Promise.all([startFakeMoney(), startFakeKyc(), startFakeProfile()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  db = await engagementDb();
  ledger = new RewardLedger(db, new MoneyClient(), engagementMetrics());
  rewards = new RewardsService(db, ledger);
  programs = new ProgramsService(db, ledger, rewards, new KycClient(), new ProfileClient());
  programs.onModuleInit();
  admin = new CampaignsService(db, new MoneyClient(), rewards);
  await db.db.update(campaigns).set({ status: 'paused' }).where(and(eq(campaigns.kind, 'cashback'), eq(campaigns.status, 'active')));
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close()]);
  await closeEngagementDb();
});

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}
const issue = (e: DomainError) => e.details?.[0]?.issue;
const walletOf = (userId: string) => balanceOf(money, `LIABILITY:USER:${userId}:PKR:AVAILABLE`);
const code = (prefix: string) => `${prefix}${Math.floor(Math.random() * 1e8)}`;

/** A forwarded event, as payments' or merchant's outbox would send it. */
function bill(userId: string, amount: string, category = 'electricity', asset = 'PKR') {
  return buildEvent({
    type: Topics.bill.paid,
    aggregateId: userId,
    traceId: 't',
    payload: { billId: randomUUID(), userId, billerId: 'kelectric', category, reference: '123', asset, amount, fee: '0.00', entryId: randomUUID(), autopayRuleId: null },
  });
}
function p2p(fromUserId: string, amount: string) {
  return buildEvent({
    type: Topics.pay.p2pSent,
    aggregateId: fromUserId,
    traceId: 't',
    payload: { paymentId: randomUUID(), fromUserId, toUserId: newId(), asset: 'PKR', amount, fee: '0.00', channel: 'tag', entryId: randomUUID() },
  });
}
const send = (e: { type: string }) => rewards.ingest(e.type, e);

/** A live cashback campaign, written by one reviewer and approved by another. */
async function liveCashback(over: Record<string, unknown> = {}) {
  const author = newId();
  const c = await admin.create(author, { kind: 'cashback', code: code('T'), name: 'Test cashback', trigger: 'bill_paid', percent: 10, maxPerGrant: '200', budget: '500', ...over });
  await admin.submit(author, c.id);
  return admin.approve(newId(), c.id);
}

async function grantsFor(userId: string) {
  return db.db.select().from(rewardGrants).where(eq(rewardGrants.userId, userId));
}

describe('the seeded programmes (ADR-019 §2)', () => {
  it('are the owner’s numbers', async () => {
    const [bills10] = await db.db.select().from(campaigns).where(eq(campaigns.code, 'BILLS10'));
    expect(bills10).toMatchObject({ kind: 'cashback', trigger: 'bill_paid', percentBps: 1000, maxPerGrantMinor: '20000', budgetMinor: '10000000' });
    const others = await db.db.select().from(campaigns).where(inArray(campaigns.code, ['REFERRAL', 'MISSIONS', 'WELCOME']));
    expect(others.map((c) => c.kind).sort()).toEqual(['mission', 'promo', 'referral']);
    expect((await db.db.select().from(missions)).length).toBeGreaterThanOrEqual(6);
  });
});

describe('cashback (S36) and points (S37) from a bill', () => {
  it('pays 10% capped at Rs 200, once per event, until the budget is spent — and then the campaign ends', async () => {
    const c = await liveCashback();
    const u = newId();
    const first = bill(u, '1500.00');
    expect(await send(first)).toEqual({ stored: true, processed: true });
    expect(await send(first)).toEqual({ stored: false, processed: false });
    let mine = (await grantsFor(u)).filter((g) => g.campaignId === c.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: 'cashback', status: 'posted', amountMinor: '15000', basisMinor: '150000' });
    expect(walletOf(u)).toBe(15_000n);
    expect(balanceOf(money, `EXPENSE:SYSTEM:REWARDS:${c.code}:PKR`)).toBe(-15_000n);
    // The person is told.
    const told = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.cashback.granted)))
      .map((r) => (r.payload as { payload: Record<string, unknown> }).payload)
      .find((p) => p.grantId === mine[0].id);
    expect(told).toMatchObject({ userId: u, amount: '150.00', basis: '1500.00', campaignCode: c.code });

    await send(bill(u, '5000.00')); // 10% is 500, capped at 200
    await send(bill(u, '3000.00')); // 300, but only 150 of the budget is left
    mine = (await grantsFor(u)).filter((g) => g.campaignId === c.id);
    expect(mine.map((g) => g.amountMinor).sort()).toEqual(['15000', '15000', '20000']);
    const [after] = await db.db.select().from(campaigns).where(eq(campaigns.id, c.id));
    expect(after).toMatchObject({ status: 'ended', spentMinor: '50000' });
    await send(bill(u, '1000.00'));
    expect((await grantsFor(u)).filter((g) => g.campaignId === c.id)).toHaveLength(3);
  });

  it('earns a point per Rs 100 of PKR spend — not on a transfer to a friend, not on another currency', async () => {
    const u = newId();
    await send(bill(u, '1550.00'));
    expect((await rewards.pointsBalance(u)).points).toBe(15);
    await send(p2p(u, '5000.00'));
    await send(bill(u, '100.00', 'electricity', 'USD'));
    expect((await rewards.pointsBalance(u)).points).toBe(15);
    expect(balanceOf(money, 'LIABILITY:SYSTEM:LOYALTY_POINTS:PKR')).toBeGreaterThanOrEqual(150n);
  });

  it('the hub’s chart: what was earned, day by day, with empty days as zeros', async () => {
    const c = await liveCashback();
    const u = newId();
    await send(bill(u, '1550.00'));
    // Ended at once, so it pays nothing on the later tests' bills.
    await db.db.update(campaigns).set({ status: 'ended' }).where(eq(campaigns.id, c.id));
    const s = await rewards.series(u, { days: '7' });
    expect(s).toMatchObject({ asset: 'PKR', days: 7 });
    expect(s.series).toHaveLength(7);
    const today = s.series[s.series.length - 1];
    expect(Number(today.cashback)).toBeGreaterThan(0);
    expect(today.points).toBe(15);
    expect(s.series.slice(0, 6).every((d) => d.total === '0.00' && d.points === 0)).toBe(true);
    expect(s.totals).toEqual({ earned: today.total, points: 15 });
    expect((await rewards.series(u, { days: '500' })).days).toBe(90);
  });

  it('a campaign’s category and per-person limit are kept', async () => {
    const gas = await liveCashback({ category: 'gas', budget: '10000' });
    const once = await liveCashback({ perUserLimit: 1, budget: '10000' });
    const u = newId();
    await send(bill(u, '1000.00', 'electricity'));
    await send(bill(u, '1000.00', 'electricity'));
    const mine = await grantsFor(u);
    expect(mine.filter((g) => g.campaignId === gas.id)).toHaveLength(0);
    expect(mine.filter((g) => g.campaignId === once.id)).toHaveLength(1);
    await admin.end(newId(), gas.id);
    await admin.end(newId(), once.id);
  });

  it('a ledger outage leaves the grant pending, and the job pays it once with its event', async () => {
    const c = await liveCashback({ budget: '1000' });
    const u = newId();
    money.failNext.count = 1;
    money.failNext.status = 503;
    await send(bill(u, '1000.00'));
    const [pending] = (await grantsFor(u)).filter((g) => g.campaignId === c.id);
    expect(pending?.status).toBe('pending');
    await ledger.reconcile(new Date(Date.now() + 60_000), (exec, g, camp) => rewards.afterGrant(exec, g, camp));
    const [paid] = (await grantsFor(u)).filter((g) => g.campaignId === c.id);
    expect(paid?.status).toBe('posted');
    expect(walletOf(u)).toBe(10_000n);
    await admin.end(newId(), c.id);
  });
});

describe('redeeming points (S38)', () => {
  it('from 500 points, 10 points = Rs 1, never more than you have — even two at once', async () => {
    const u = newId();
    await send(bill(u, '60000.00')); // 600 points
    expect(issue(await refusal(rewards.redeem(u, 400)))).toBe('below_minimum');
    const both = await Promise.allSettled([rewards.redeem(u, 500), rewards.redeem(u, 500)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = both.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((lost.reason as DomainError).details?.[0]?.issue).toBe('not_enough_points');
    expect(walletOf(u)).toBe(5_000n);
    expect(await rewards.pointsBalance(u)).toMatchObject({ points: 100, earned: 600, redeemed: 500 });
    const history = await rewards.pointsHistory(u, {});
    expect(history.data.map((p) => p.kind)).toEqual(['redeem', 'earn']);
  });
});

describe('referrals', () => {
  async function friendOf(inviter: string) {
    const friend = newId();
    await programs.apply(friend, await programs.codeOf(inviter));
    kyc.tiers.set(friend, 'tier1');
    return friend;
  }

  it('pay the inviter Rs 200 and the friend Rs 100 once the friend is verified and pays Rs 500', async () => {
    const inviter = newId();
    const myCode = await programs.codeOf(inviter);
    expect(myCode).toMatch(/^FF[A-Z0-9]{6}$/);
    expect(await programs.codeOf(inviter)).toBe(myCode);
    const friend = newId();
    expect(issue(await refusal(programs.apply(inviter, myCode)))).toBe('own_code');
    await programs.apply(friend, myCode);
    expect(issue(await refusal(programs.apply(friend, myCode)))).toBe('already_referred');
    expect(issue(await refusal(programs.apply(inviter, await programs.codeOf(friend))))).toBe('circular');

    await send(p2p(friend, '600.00')); // not verified yet
    expect((await programs.overview(inviter)).pendingCount).toBe(1);
    kyc.tiers.set(friend, 'tier1');
    await send(p2p(friend, '400.00')); // too small
    expect((await programs.overview(inviter)).pendingCount).toBe(1);
    await send(p2p(friend, '500.00'));
    const view = await programs.overview(inviter);
    expect(view).toMatchObject({ rewardedCount: 1, pendingCount: 0, earned: '200.00', nextReward: '200.00' });
    expect(walletOf(inviter)).toBe(20_000n);
    expect(walletOf(friend)).toBe(10_000n);
    const ev = (await db.db.select().from(outbox).where(eq(outbox.topic, Topics.referral.completed)))
      .map((r) => (r.payload as { payload: Record<string, unknown> }).payload)
      .find((p) => p.inviterUserId === inviter);
    expect(ev).toMatchObject({ inviteeUserId: friend, inviterAmount: '200.00', inviteeAmount: '100.00' });
  });

  it('pays Rs 300 from the fifth friend, and refuses a code after a first payment', async () => {
    const inviter = newId();
    const paid: bigint[] = [];
    for (let i = 0; i < 5; i++) {
      const before = walletOf(inviter);
      await send(p2p(await friendOf(inviter), '500.00'));
      paid.push(walletOf(inviter) - before);
    }
    expect(paid).toEqual([20_000n, 20_000n, 20_000n, 20_000n, 30_000n]);
    expect((await programs.overview(inviter)).tiers).toEqual([
      { from: 1, to: 4, amount: '200.00' },
      { from: 5, to: 9, amount: '300.00' },
      { from: 10, to: null, amount: '500.00' },
    ]);
    const late = newId();
    await send(bill(late, '100.00'));
    expect(issue(await refusal(programs.apply(late, await programs.codeOf(inviter))))).toBe('too_late');
  });
});

describe('promo codes and their abuse limits', () => {
  async function promo(over: Record<string, unknown> = {}) {
    const author = newId();
    const c = await admin.create(author, { kind: 'promo', code: code('P'), name: 'Test promo', budget: '1000' });
    await admin.submit(author, c.id);
    await admin.approve(newId(), c.id);
    return admin.createPromo(newId(), {
      campaignId: c.id,
      code: code('TEST'),
      reward: '100',
      maxRedemptions: 2,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      ...over,
    });
  }

  it('pay a verified customer once per code, and run out at their cap', async () => {
    const p = await promo();
    const u = newId();
    expect(issue(await refusal(programs.redeemPromo(u, p.code)))).toBe('kyc_required');
    kyc.tiers.set(u, 'tier1');
    const got = await programs.redeemPromo(u, ` ${p.code.toLowerCase()} `);
    expect(got).toMatchObject({ code: p.code, kind: 'promo', amount: '100.00', status: 'posted' });
    expect(walletOf(u)).toBe(10_000n);
    expect(issue(await refusal(programs.redeemPromo(u, p.code)))).toBe('already_redeemed');
    const v = newId();
    kyc.tiers.set(v, 'tier1');
    await programs.redeemPromo(v, p.code);
    const w = newId();
    kyc.tiers.set(w, 'tier1');
    expect(issue(await refusal(programs.redeemPromo(w, p.code)))).toBe('promo_exhausted');
    expect((await programs.promoHistory(u)).data[0]).toMatchObject({ code: p.code, amount: '100.00' });
  });

  it('throttle guessing, refuse an expired code, and allow three codes in thirty days', async () => {
    const u = newId();
    kyc.tiers.set(u, 'tier1');
    for (let i = 0; i < 5; i++) expect(issue(await refusal(programs.redeemPromo(u, `NOPE${i}XX`)))).toBe('invalid_code');
    expect(issue(await refusal(programs.redeemPromo(u, 'NOPE9XX')))).toBe('too_many_attempts');

    const expired = await promo();
    await db.db.execute(sql`UPDATE engagement.promo_codes SET expires_at = now() - interval '1 minute' WHERE id = ${expired.id}::uuid`);
    const v = newId();
    kyc.tiers.set(v, 'tier1');
    expect(issue(await refusal(programs.redeemPromo(v, expired.code)))).toBe('expired');

    const many = newId();
    kyc.tiers.set(many, 'tier1');
    for (let i = 0; i < 3; i++) await programs.redeemPromo(many, (await promo()).code);
    expect(issue(await refusal(programs.redeemPromo(many, (await promo()).code)))).toBe('promo_limit');
  });
});

describe('missions', () => {
  it('count from the events, pay once, and keep a weekly streak', async () => {
    const u = newId();
    let list = (await programs.missions(u)).data;
    expect(list.find((m) => m.code === 'FIRST_BILL')).toMatchObject({ progress: 0, claimable: false });
    expect(issue(await refusal(programs.claim(u, 'FIRST_BILL')))).toBe('not_complete');
    for (let i = 0; i < 3; i++) await send(bill(u, '50.00'));
    list = (await programs.missions(u)).data;
    expect(list.find((m) => m.code === 'FIRST_BILL')).toMatchObject({ progress: 1, complete: true, claimable: true });
    expect(list.find((m) => m.code === 'BILLS_3_WEEK')).toMatchObject({ progress: 3, claimable: true, streak: 0 });
    const claimed = await programs.claim(u, 'FIRST_BILL');
    expect(claimed.points).toMatchObject({ kind: 'earn', points: 100 });
    expect(issue(await refusal(programs.claim(u, 'FIRST_BILL')))).toBe('already_claimed');
    await programs.claim(u, 'BILLS_3_WEEK');
    list = (await programs.missions(u)).data;
    expect(list.find((m) => m.code === 'BILLS_3_WEEK')).toMatchObject({ claimed: true, claimable: false, streak: 1 });
    expect((await rewards.pointsBalance(u)).points).toBe(400);
  });
});

describe('the campaign manager (admin #52)', () => {
  it('needs a second person to approve, and checks every rule', async () => {
    const author = newId();
    const c = await admin.create(author, { kind: 'cashback', code: code('A'), name: 'Rule test', trigger: 'topup', percent: 5, maxPerGrant: '50', budget: '1000' });
    expect(c.status).toBe('draft');
    expect(issue(await refusal(admin.approve(newId(), c.id)))).toBe('campaign_draft');
    await admin.submit(author, c.id);
    expect(issue(await refusal(admin.approve(author, c.id)))).toBe('own_campaign');
    const live = await admin.approve(newId(), c.id);
    expect(live.status).toBe('active');
    expect((await admin.pause(newId(), c.id)).status).toBe('paused');
    expect((await admin.resume(newId(), c.id)).status).toBe('active');
    expect((await admin.end(newId(), c.id)).status).toBe('ended');
    expect(issue(await refusal(admin.create(author, { kind: 'cashback', code: code('B'), name: 'Bad', trigger: 'topup', percent: 0, maxPerGrant: '50', budget: '10' })))).toBe('malformed');
    expect(issue(await refusal(admin.create(author, { kind: 'cashback', code: code('B'), name: 'Bad', trigger: 'topup', category: 'gas', percent: 5, maxPerGrant: '50', budget: '10' })))).toBe('malformed');
    expect(issue(await refusal(admin.create(author, { kind: 'referral', code: code('B'), name: 'Bad', budget: '10' })))).toBe('malformed');
    const detail = await admin.detail(c.id);
    expect(detail.campaign).toMatchObject({ budget: '1000.00', remaining: '1000.00' });
    const overview = await admin.overview();
    expect(overview.points).toHaveProperty('liability');
    expect(overview.missions.length).toBeGreaterThanOrEqual(6);
  });
});
