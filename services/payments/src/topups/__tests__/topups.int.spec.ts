import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { RiskService } from '../../policy/risk.service.js';
import { OperatorGateway } from '../operator.gateway.js';
import { TopupsService } from '../topups.service.js';
import { DonationsService } from '../../donations/donations.service.js';
import { VouchersService } from '../../vouchers/vouchers.service.js';
import { donations, outbox, topups, vouchers } from '../../db/schema.js';
import {
  closePaymentsDb,
  fakeBalance,
  fundFake,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;
let topupsSvc: TopupsService;
let donationsSvc: DonationsService;
let vouchersSvc: VouchersService;
let activity: ActivityService;
const gateway = new OperatorGateway();

function build() {
  const moneyClient = new MoneyClient();
  const metrics = paymentsMetrics();
  const risk = new RiskService(db, moneyClient, metrics);
  return {
    topups: new TopupsService(db, gateway, moneyClient, risk, metrics),
    donations: new DonationsService(db, gateway, moneyClient, risk, metrics),
    vouchers: new VouchersService(db, moneyClient, risk, metrics),
  };
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
  process.env.TOPUP_FEE_BPS = '0';

  const built = build();
  topupsSvc = built.topups;
  donationsSvc = built.donations;
  vouchersSvc = built.vouchers;
  activity = new ActivityService(db, new MoneyClient(), new ProfileClient());
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

let n = 0;
const key = () => `tu-${Date.now()}-${n++}-${Math.random().toString(36).slice(2)}`;
/**
 * A Jazz number that **cannot** end in a trigger suffix.
 *
 * The previous version claimed this in a comment and did not do it: it ended
 * with `String(Date.now()).slice(-4)`, which is the millisecond within a
 * ten-second window and therefore takes the value `7777` (operator outage) or
 * `9999` (unknown subscriber) for one millisecond in every ten thousand. The
 * suite calls this many times per run, and on 2026-08-27 it finally landed on
 * `7777` — "Jazz is not accepting top-ups right now" in a test about renaming a
 * saved number, on a run where nothing had changed.
 *
 * A wall-clock-dependent test is worse than a failing one: it passes for months
 * and then fails on a day when somebody is trying to decide whether their work
 * is finished.
 *
 * Fixed by construction rather than by retry. Every trigger is four identical
 * digits, so ending on a digit that is neither `7` nor `9` makes all of them
 * unreachable — and the assertion below keeps that true if a trigger is ever
 * added that this reasoning does not cover.
 */
const jazz = (): string => {
  const msisdn = `0300${String(n++).padStart(3, '0')}${String(Date.now()).slice(-3)}1`;
  for (const suffix of Object.values(OperatorGateway.TRIGGERS)) {
    if (msisdn.endsWith(suffix)) {
      throw new Error(`test number generator produced the ${suffix} trigger: ${msisdn}`);
    }
  }
  return msisdn;
};

function user(fund = 1_000_000_00n): string {
  const id = newUserId();
  fundFake(money, id, 'USD', fund);
  return id;
}

const ctx = (id: string) => ({
  userId: id,
  tier: 'tier2',
  hasStepUp: true,
  idempotencyKey: key(),
});

async function eventsFor(topic: string, userId: string) {
  return db.db
    .select()
    .from(outbox)
    .where(sql`${outbox.topic} = ${topic} AND ${outbox.payload}->'payload'->>'userId' = ${userId}`);
}

describe('operator detection', () => {
  it('normalises every spelling a person might type into one number', () => {
    // A top-up that fails on a space is a top-up nobody completes.
    const want = '923001234567';
    for (const raw of ['03001234567', '+92 300 1234567', '92-300-1234567', '0092 3001234567']) {
      expect(gateway.normalise(raw), raw).toBe(want);
    }
  });

  it('rejects something that is not a phone number', () => {
    expect(() => gateway.normalise('hello')).toThrow();
    expect(() => gateway.normalise('12')).toThrow();
  });

  it('picks the operator by longest prefix, not first match', () => {
    // 355 is SCO Mobile. A naive scan that matched `35…` loosely, or stopped at
    // the first candidate, would hand this to whoever is listed first.
    expect(gateway.detect('03551234567').operator?.id).toBe('scom');
    expect(gateway.detect('03001234567').operator?.id).toBe('jazz');
    expect(gateway.detect('03451234567').operator?.id).toBe('telenor-pk');
  });

  it('admits when it is guessing', () => {
    // Detection is a prefix table, not an HLR query. A number in a range nobody
    // owns must not be presented as a confident answer — the UI opens the
    // picker on this flag.
    const known = gateway.detect('03001234567');
    expect(known.confident).toBe(true);

    const unknown = gateway.detect('03991234567');
    expect(unknown.confident).toBe(false);
  });

  it('knows an international number from a local one', () => {
    expect(gateway.isInternational('+971501234567')).toBe(true);
    expect(gateway.isInternational('03001234567')).toBe(false);
  });
});

describe('top-ups', () => {
  it('recharges a number and posts S10 to the operator settlement account', async () => {
    const u = user();
    const before = fakeBalance(money, u, 'USD');
    const t = await topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '5.00' });

    expect(t.status).toBe('completed');
    expect(t.operatorName).toBe('Jazz');
    expect(t.msisdn.startsWith('+92')).toBe(true);
    expect(t.operatorRef).toMatch(/^TX[0-9A-F]{10}$/);
    expect(before - fakeBalance(money, u, 'USD')).toBe(5_00n);

    const posted = money.ledger.received.find((e) => e.idempotencyKey === `topup:${t.id}`);
    expect(posted, 'no ledger entry for the top-up').toBeTruthy();
    expect(posted!.postings.map((p) => p.account)).toContain(
      'ASSET:SYSTEM:SETTLEMENT:OPERATOR:USD',
    );
  });

  it('emits topup.completed, and it satisfies the P4.1 contract', async () => {
    const u = user();
    const t = await topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '3.00' });
    const [event] = await eventsFor(Topics.topup.completed, u);
    expect(validateEvent(Topics.topup.completed, event.payload)).toEqual({ ok: true });
    const p = (event.payload as { payload: Record<string, unknown> }).payload;
    // The contract calls this E.164, which carries the `+`.
    expect(String(p.msisdn).startsWith('+')).toBe(true);
    expect(p.topupId).toBe(t.id);
  });

  it('charges the bundle price, not whatever the client sent', async () => {
    const u = user();
    const bundle = gateway.findBundle('jazz-weekly-hybrid')!;
    const t = await topupsSvc.create(ctx(u), { msisdn: jazz(), bundleId: bundle.id });
    expect(t.amount).toBe((Number(bundle.priceMinor) / 100).toFixed(2));
    expect(t.bundleName).toBe(bundle.name);
  });

  it('refuses an amount and a bundle together, or neither', async () => {
    // Both would mean two prices and a silent decision about which one is
    // charged; neither is a purchase with no price at all.
    const u = user();
    await expect(
      topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '5.00', bundleId: 'jazz-daily-data' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    await expect(topupsSvc.create(ctx(u), { msisdn: jazz() })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('refuses a bundle from a different network', async () => {
    const u = user();
    await expect(
      topupsSvc.create(ctx(u), { msisdn: jazz(), bundleId: 'zong-weekly-data' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('lets the client override a wrong detection', async () => {
    // Portability makes prefix detection wrong sometimes, and the person
    // holding the phone knows better than the prefix table.
    const u = user();
    const t = await topupsSvc.create(ctx(u), {
      msisdn: jazz(),
      operatorId: 'zong',
      amount: '2.00',
    });
    expect(t.operatorId).toBe('zong');
  });

  it('keeps an outage distinct from an unknown subscriber', async () => {
    // These lead a person to do opposite things: wait, or check the number.
    const u = user();
    await expect(
      topupsSvc.create(ctx(u), { msisdn: '03001237777', amount: '5.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.SERVICE_UNAVAILABLE });
    await expect(
      topupsSvc.create(ctx(u), { msisdn: '03001239999', amount: '5.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('refuses an amount outside what the operator accepts', async () => {
    const u = user();
    await expect(
      topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '900.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('tops up once when the button is pressed twice', async () => {
    const u = user();
    const c = ctx(u);
    const before = fakeBalance(money, u, 'USD');
    const a = await topupsSvc.create(c, { msisdn: jazz(), amount: '4.00' });
    const b = await topupsSvc.create(c, { msisdn: jazz(), amount: '4.00' });
    expect(b.id).toBe(a.id);
    expect(b.replayed).toBe(true);
    expect(before - fakeBalance(money, u, 'USD')).toBe(4_00n);
  });

  it('marks an international number as such', async () => {
    const u = user();
    const t = await topupsSvc.create(ctx(u), { msisdn: '+971501234561', amount: '10.00' });
    expect(t.international).toBe(true);
    expect(t.operatorName).toBe('Etisalat');
  });

  it('saves a number when asked, and renames rather than duplicating', async () => {
    const u = user();
    const number = jazz();
    await topupsSvc.create(ctx(u), { msisdn: number, amount: '2.00', saveAs: 'Mum' });
    await topupsSvc.saveNumber(u, { msisdn: number, label: 'Mum mobile' });

    const saved = await topupsSvc.listNumbers(u);
    expect(saved).toHaveLength(1);
    expect(saved[0].label).toBe('Mum mobile');
    // Resolved fresh, so a ported number shows the network it is on now.
    expect(saved[0].operator?.id).toBe('jazz');
  });

  it('leaves the row payable when the wallet is empty', async () => {
    const u = user(0n);
    await expect(topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '5.00' })).rejects.toMatchObject(
      { code: ErrorCode.INSUFFICIENT_FUNDS },
    );
    const [row] = await db.db.select().from(topups).where(eq(topups.userId, u));
    expect(row?.status).toBe('failed');
  });
});

describe('donations', () => {
  it('donates with no fee at all', async () => {
    const u = user();
    const before = fakeBalance(money, u, 'USD');
    const d = await donationsSvc.donate(ctx(u), { causeId: 'clean-water', amount: '25.00' });

    expect(d.status).toBe('completed');
    expect(d.causeName).toBe('Clean Water Fund');
    // Exactly the donation, not a penny more: the whole point of §3c's rule.
    expect(before - fakeBalance(money, u, 'USD')).toBe(25_00n);

    const posted = money.ledger.received.find((e) => e.idempotencyKey === `donation:${d.id}`);
    expect(posted!.postings).toHaveLength(2);
    expect(posted!.postings.map((p) => p.account)).toContain('ASSET:SYSTEM:SETTLEMENT:CAUSE:USD');
    expect(posted!.postings.map((p) => p.account).join()).not.toContain(':FEES:');
  });

  it('emits topup.donation.made against the contract', async () => {
    const u = user();
    const d = await donationsSvc.donate(ctx(u), {
      causeId: 'school-meals',
      amount: '10.00',
      anonymous: true,
    });
    const [event] = await eventsFor(Topics.topup.donationMade, u);
    expect(validateEvent(Topics.topup.donationMade, event.payload)).toEqual({ ok: true });
    const p = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(p.anonymous).toBe(true);
    expect(p.donationId).toBe(d.id);
  });

  it('keeps an anonymous donation attributable to us', async () => {
    // Anonymous is a promise to the cause, not a reason to lose the record —
    // the donor still needs a receipt with their name on it.
    const u = user();
    const d = await donationsSvc.donate(ctx(u), {
      causeId: 'girls-education',
      amount: '15.00',
      anonymous: true,
    });
    const [row] = await db.db.select().from(donations).where(eq(donations.id, d.id));
    expect(row?.userId).toBe(u);
    expect(row?.anonymous).toBe(true);
  });

  it('refuses a recurring donation rather than silently ignoring it', async () => {
    // The column, the DTO and the event contract all carry `recurring`, and
    // nothing repeats a donation. Accepting it would let somebody tick
    // "monthly", see it succeed, and never donate again — a flag that does
    // nothing is worse than an absent one, because the absent one makes no
    // promise.
    await expect(
      donationsSvc.donate(ctx(user()), {
        causeId: 'clean-water',
        amount: '5.00',
        recurring: true,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('refuses an unknown cause', async () => {
    await expect(
      donationsSvc.donate(ctx(user()), { causeId: 'not-a-cause', amount: '5.00' }),
    ).rejects.toThrow(/unknown cause/i);
  });
});

describe('vouchers', () => {
  it('returns the code exactly once and never stores it', async () => {
    const u = user();
    const bought = await vouchersSvc.buy(ctx(u), { amount: '25.00' });

    expect(bought.code).toMatch(/^FIN(-[A-Z0-9]{4}){3}$/);
    expect(bought.maskedCode).toMatch(/^FIN-[A-Z0-9]{4}-••••-••••$/);

    // The database holds a hash and a prefix. Nothing in it can reconstruct the
    // code, which is what makes a dump of this table not a payout.
    const [row] = await db.db.select().from(vouchers).where(eq(vouchers.id, bought.id));
    expect(row.codeHash).not.toContain(bought.code!.replace(/-/g, ''));
    expect(JSON.stringify(row)).not.toContain(bought.code!.slice(8));

    // And listing it back never reveals it.
    const mine = await vouchersSvc.mine(u);
    expect(JSON.stringify(mine)).not.toContain(bought.code!.slice(8));
  });

  it('posts S11 — a liability, not a settlement account', async () => {
    // No money leaves the platform when a voucher is bought, so routing it
    // through settlement would claim an outside party is owed when none is.
    const u = user();
    const v = await vouchersSvc.buy(ctx(u), { amount: '10.00' });
    const posted = money.ledger.received.find((e) => e.idempotencyKey === `voucher:${v.id}:purchase`);
    expect(posted!.postings.map((p) => p.account)).toContain(
      'LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:USD',
    );
    expect(posted!.postings.map((p) => p.account).join()).not.toContain('SETTLEMENT');
  });

  it('refuses a face value that is not a published denomination', async () => {
    await expect(vouchersSvc.buy(ctx(user()), { amount: '7.30' })).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('redeems into somebody else’s wallet — the gift case', async () => {
    const buyer = user();
    const friend = user();
    const bought = await vouchersSvc.buy(ctx(buyer), { amount: '50.00' });
    const before = fakeBalance(money, friend, 'USD');

    const redeemed = await vouchersSvc.redeem({ userId: friend, tier: 'tier2' }, {
      code: bought.code!,
    });

    expect(redeemed.status).toBe('redeemed');
    expect(fakeBalance(money, friend, 'USD') - before).toBe(50_00n);

    const posted = money.ledger.received.find(
      (e) => e.idempotencyKey === `voucher:${bought.id}:redeem`,
    );
    expect(posted!.postings.map((p) => `${p.direction} ${p.account}`)).toContain(
      'DR LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:USD',
    );
  });

  it('accepts a code however the holder types it', async () => {
    const buyer = user();
    const friend = user();
    const bought = await vouchersSvc.buy(ctx(buyer), { amount: '5.00' });
    const messy = bought.code!.toLowerCase().replace(/-/g, ' ');

    const redeemed = await vouchersSvc.redeem({ userId: friend, tier: 'tier2' }, { code: messy });
    expect(redeemed.status).toBe('redeemed');
  });

  it('cannot be redeemed twice', async () => {
    const buyer = user();
    const first = user();
    const second = user();
    const bought = await vouchersSvc.buy(ctx(buyer), { amount: '10.00' });

    await vouchersSvc.redeem({ userId: first, tier: 'tier2' }, { code: bought.code! });
    const before = fakeBalance(money, second, 'USD');
    await expect(
      vouchersSvc.redeem({ userId: second, tier: 'tier2' }, { code: bought.code! }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
    expect(fakeBalance(money, second, 'USD')).toBe(before);
  });

  it('survives two holders racing on the same code', async () => {
    // The conditional UPDATE is the claim. A read-then-write would have a
    // window between the read and the write, and for a bearer instrument that
    // window is the attack.
    const buyer = user();
    const a = user();
    const b = user();
    const bought = await vouchersSvc.buy(ctx(buyer), { amount: '25.00' });

    const results = await Promise.allSettled([
      vouchersSvc.redeem({ userId: a, tier: 'tier2' }, { code: bought.code! }),
      vouchersSvc.redeem({ userId: b, tier: 'tier2' }, { code: bought.code! }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

    const credited = money.ledger.received.filter(
      (e) => e.idempotencyKey === `voucher:${bought.id}:redeem`,
    );
    expect(credited.length).toBeLessThanOrEqual(1);
  });

  it('says the same thing for every bad code', async () => {
    // Distinguishing "no such code" from "already used" would tell somebody
    // guessing which guesses were once real.
    const u = user();
    const messages: string[] = [];
    for (const code of ['FIN-AAAA-BBBB-CCCC', 'FIN-2222-3333-4444', 'nonsense']) {
      await vouchersSvc
        .redeem({ userId: u, tier: 'tier2' }, { code })
        .catch((e: Error) => messages.push(e.message));
    }
    expect(new Set(messages).size).toBe(1);
  });

  it('refuses an expired voucher', async () => {
    const buyer = user();
    const holder = user();
    const bought = await vouchersSvc.buy(ctx(buyer), { amount: '5.00' });
    await db.db
      .update(vouchers)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(vouchers.id, bought.id));

    await expect(
      vouchersSvc.redeem({ userId: holder, tier: 'tier2' }, { code: bought.code! }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });
});

describe('voucher expiry', () => {
  it('returns an expired voucher’s money to the buyer', async () => {
    // `expired` was in the enum from the first migration and nothing could set
    // it. `redeem` already refused a stale voucher, so the money was
    // unreachable — but the row stayed `issued`, so VOUCHERS_OUTSTANDING only
    // ever grew and stopped being the liability §3c says it is.
    const buyer = user();
    const v = await vouchersSvc.buy(ctx(buyer), { amount: '25.00' });
    const afterBuy = fakeBalance(money, buyer, 'USD');

    await db.db
      .update(vouchers)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(vouchers.id, v.id));

    const { expired } = await vouchersSvc.expireDue();
    expect(expired).toBeGreaterThanOrEqual(1);

    // Refunded, not booked as breakage: keeping money because somebody forgot
    // is defensible in a spreadsheet and indefensible to the person it
    // happened to.
    expect(fakeBalance(money, buyer, 'USD') - afterBuy).toBe(25_00n);

    const [row] = await db.db.select().from(vouchers).where(eq(vouchers.id, v.id));
    expect(row?.status).toBe('expired');
    expect(row?.redeemEntryId).toBeTruthy();

    // The release reverses the liability, using S11's redeem shape.
    const posted = money.ledger.received.find((e) => e.idempotencyKey === `voucher:${v.id}:redeem`);
    expect(posted!.postings.map((p) => `${p.direction} ${p.account}`)).toContain(
      'DR LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:USD',
    );
  });

  it('never refunds a voucher whose purchase was never funded', async () => {
    // Found by the live walk, not by this suite. The integration tests share
    // the real database and post to a *fake* ledger, so they leave `issued`
    // rows that never credited VOUCHERS_OUTSTANDING. The sweep expired one,
    // debited money that belonged to a genuinely funded voucher, and the real
    // one then failed with "balance 0, needs 500".
    //
    // Refunding money the platform never received is wrong however the row got
    // there, so the sweep now requires a purchase entry.
    const buyer = user();
    const v = await vouchersSvc.buy(ctx(buyer), { amount: '5.00' });
    await db.db
      .update(vouchers)
      .set({ purchaseEntryId: null, expiresAt: new Date(Date.now() - 1000) })
      .where(eq(vouchers.id, v.id));

    const balanceBefore = fakeBalance(money, buyer, 'USD');
    await vouchersSvc.expireDue();

    const [row] = await db.db.select().from(vouchers).where(eq(vouchers.id, v.id));
    expect(row?.status, 'an unfunded voucher must not be expired-and-refunded').toBe('issued');
    expect(fakeBalance(money, buyer, 'USD')).toBe(balanceBefore);
  });

  it('leaves a voucher that has not expired alone', async () => {
    const buyer = user();
    const v = await vouchersSvc.buy(ctx(buyer), { amount: '5.00' });
    await vouchersSvc.expireDue();
    const [row] = await db.db.select().from(vouchers).where(eq(vouchers.id, v.id));
    expect(row?.status).toBe('issued');
  });

  it('cannot pay out twice when expiry races a redemption', async () => {
    // Both paths use the ledger key `voucher:<id>:redeem`, and both claim the
    // row with a conditional update. A voucher has exactly one release.
    const buyer = user();
    const holder = user();
    const v = await vouchersSvc.buy(ctx(buyer), { amount: '10.00' });
    await db.db
      .update(vouchers)
      .set({ expiresAt: new Date(Date.now() + 60_000) })
      .where(eq(vouchers.id, v.id));

    await vouchersSvc.redeem({ userId: holder, tier: 'tier2' }, { code: v.code! });
    // Now backdate it and sweep: the voucher is already redeemed, so the sweep
    // must not find it.
    await db.db
      .update(vouchers)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(vouchers.id, v.id));
    const { expired } = await vouchersSvc.expireDue();

    const releases = money.ledger.received.filter(
      (e) => e.idempotencyKey === `voucher:${v.id}:redeem`,
    );
    expect(releases.length).toBe(1);
    void expired;
  });

  it('is idempotent across repeated sweeps', async () => {
    const buyer = user();
    const v = await vouchersSvc.buy(ctx(buyer), { amount: '5.00' });
    await db.db
      .update(vouchers)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(vouchers.id, v.id));

    await vouchersSvc.expireDue();
    const balanceAfterFirst = fakeBalance(money, buyer, 'USD');
    await vouchersSvc.expireDue();
    await vouchersSvc.expireDue();

    expect(fakeBalance(money, buyer, 'USD')).toBe(balanceAfterFirst);
  });
});

describe('all three appear in the activity feed', () => {
  it('shows a top-up, a donation and both sides of a voucher', async () => {
    // The seam P4.3's audit proved a subsystem's own tests never cover: money
    // left the wallet, and the one screen that answers "where did it go" has to
    // say so.
    const u = user();
    const friend = user();

    const t = await topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '6.00' });
    const d = await donationsSvc.donate(ctx(u), { causeId: 'mobile-clinics', amount: '12.00' });
    const v = await vouchersSvc.buy(ctx(u), { amount: '25.00' });
    await vouchersSvc.redeem({ userId: friend, tier: 'tier2' }, { code: v.code! });

    const feed = await activity.list(u, 50);
    const kinds = new Map(feed.data.map((i) => [i.id, i]));

    expect(kinds.get(t.id)?.kind).toBe('topup');
    expect(kinds.get(t.id)?.direction).toBe('out');
    expect(kinds.get(t.id)?.counterparty).toBe(t.msisdn);

    expect(kinds.get(d.id)?.kind).toBe('donation');
    expect(kinds.get(d.id)?.counterparty).toBe('Mobile Health Clinics');

    // The buyer sees it leaving...
    expect(kinds.get(v.id)?.kind).toBe('voucher');
    expect(kinds.get(v.id)?.direction).toBe('out');

    // ...and the redeemer sees it arriving, from the same row.
    const theirs = await activity.list(friend, 50);
    const got = theirs.data.find((i) => i.id === v.id);
    expect(got?.direction).toBe('in');
  });

  it('resolves a top-up and a donation by id, so receipts can be generated', async () => {
    const u = user();
    const t = await topupsSvc.create(ctx(u), { msisdn: jazz(), amount: '2.00' });
    const d = await donationsSvc.donate(ctx(u), { causeId: 'winter-shelter', amount: '8.00' });

    expect((await activity.one(u, t.id)).kind).toBe('topup');
    expect((await activity.one(u, d.id)).kind).toBe('donation');
  });
});
