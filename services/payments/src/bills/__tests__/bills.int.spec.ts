import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, eventEnvelopeSchema, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { ActivityService } from '../../activity/activity.service.js';
import { RiskService } from '../../policy/risk.service.js';
import { BillerGateway } from '../biller.gateway.js';
import { BillsService } from '../bills.service.js';
import { bills, billStatusHistory, outbox } from '../../db/schema.js';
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
let service: BillsService;
let activity: ActivityService;
const gateway = new BillerGateway();

function build(): BillsService {
  const moneyClient = new MoneyClient();
  const metrics = paymentsMetrics();
  return new BillsService(
    db,
    gateway,
    moneyClient,
    new RiskService(db, moneyClient, metrics),
    metrics,
  );
}

beforeAll(async () => {
  money = await startFakeMoney();
  profile = await startFakeProfile();
  db = await paymentsDb();
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.USER_PROFILE_SERVICE_URL = profile.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  // High enough that "large amount" never fires; the step-up rules under test
  // here are the first-time-counterparty ones.
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
  process.env.BILL_FEE_BPS = '0';
  service = build();
  activity = new ActivityService(db, new MoneyClient(), new ProfileClient());
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

let n = 0;
/**
 * A distinct 14-digit reference, ending in no trigger suffix unless asked.
 *
 * The counter is in the middle on purpose. Appending it and truncating to a
 * fixed width — which is what this did originally — slices the counter off, so
 * every call within the same millisecond returns the same reference. Nothing
 * here failed because each test uses a fresh user and the idempotency key is
 * scoped per user, but "distinct" was not what it produced.
 */
const ref = (suffix = '1234') =>
  `04${String(n++).padStart(4, '0')}${String(Date.now()).slice(-4)}${suffix}`;

function user(fund = 1_000_000_00n): string {
  const id = newUserId();
  fundFake(money, id, 'USD', fund);
  return id;
}

/** The postings the fake ledger actually received for a bill. */
function postingsFor(billId: string) {
  const entry = money.ledger.received.find((r) => r.idempotencyKey === `bill:${billId}`);
  return entry?.postings ?? [];
}

const stepUp = (id: string) => ({ userId: id, tier: 'tier2', hasStepUp: true });

describe('bills — fetching', () => {
  it('returns a deterministic bill and records that the user looked', async () => {
    const u = user();
    const r = ref();
    const bill = await service.fetch(u, { billerId: 'metro-power', reference: r });

    expect(bill.status).toBe('fetched');
    expect(bill.customerName).toMatch(/^\S+ \S+$/);
    expect(Number(bill.amount)).toBeGreaterThan(0);

    // Fetching is a row, not just a response: a lookup never followed by a
    // payment is itself worth seeing, which is why `bill.fetched` is a topic.
    const [row] = await db.db.select().from(bills).where(eq(bills.id, bill.id));
    expect(row?.status).toBe('fetched');
  });

  it('returns the same bill when fetched twice, without creating a second row', async () => {
    const u = user();
    const r = ref();
    const a = await service.fetch(u, { billerId: 'metro-power', reference: r });
    const b = await service.fetch(u, { billerId: 'metro-power', reference: r });

    expect(b.id).toBe(a.id);
    const rows = await db.db.select().from(bills).where(eq(bills.userId, u));
    expect(rows).toHaveLength(1);
  });

  it('emits bill.fetched, and it satisfies the P4.1 contract', async () => {
    const u = user();
    const bill = await service.fetch(u, { billerId: 'city-gas', reference: ref() });

    const [event] = await db.db
      .select()
      .from(outbox)
      .where(sql`${outbox.topic} = ${Topics.bill.fetched} AND ${outbox.payload}->>'aggregateId' = ${bill.id}`);

    expect(event, 'no bill.fetched event').toBeTruthy();
    expect(eventEnvelopeSchema.safeParse(event.payload).success).toBe(true);
    // Validated against the catalogue's own contract, not against a shape typed
    // into this test — the latter only proves the code agrees with the test.
    expect(validateEvent(Topics.bill.fetched, event.payload)).toEqual({ ok: true });
  });

  it('includes the surcharge in `amount` on an overdue bill', async () => {
    // The event contract says the surcharge is already inside `amount`, and the
    // API says the same word means the same thing. This is the case where two
    // definitions would diverge, so it is the case worth asserting.
    const bill = await service.fetch(user(), {
      billerId: 'metro-power',
      reference: ref(BillerGateway.TRIGGERS.OVERDUE),
    });
    expect(Number(bill.surcharge)).toBeGreaterThan(0);
    expect(Number(bill.amount)).toBeGreaterThan(Number(bill.surcharge));
    expect(bill.overdue).toBe(true);
  });

  it('distinguishes a biller outage from an unknown reference', async () => {
    // These must not collapse into one error: "try again shortly" and "check
    // what you typed" lead a person to do opposite things.
    await expect(
      service.fetch(user(), {
        billerId: 'metro-power',
        reference: ref(BillerGateway.TRIGGERS.OUTAGE),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.SERVICE_UNAVAILABLE });

    await expect(
      service.fetch(user(), {
        billerId: 'metro-power',
        reference: ref(BillerGateway.TRIGGERS.NOT_FOUND),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  });

  it('refuses an asset whose scale would reinterpret the amount', async () => {
    // The simulator emits minor units of a two-decimal currency. Read as an
    // 8-decimal asset, 4,275 is 0.00004275 rather than 42.75.
    await expect(
      service.fetch(user(), { billerId: 'metro-power', reference: ref(), asset: 'BTC' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });
});

describe('bills — paying', () => {
  it('debits the gross and credits the biller settlement account (S10)', async () => {
    const u = user();
    const bill = await service.fetch(u, { billerId: 'metro-power', reference: ref() });
    const before = fakeBalance(money, u, 'USD');

    const paid = await service.pay(stepUp(u), bill.id);
    expect(paid.status).toBe('paid');
    expect(paid.entryId).toBeTruthy();

    const codes = postingsFor(bill.id).map((p) => `${p.direction} ${p.account}`);
    expect(codes).toContain(`DR LIABILITY:USER:${u}:USD:AVAILABLE`);
    expect(codes).toContain('CR ASSET:SYSTEM:SETTLEMENT:BILLER:USD');

    // The wallet fell by exactly the total, not by the bill alone.
    const totalMinor = BigInt(Math.round(Number(paid.total) * 100));
    expect(before - fakeBalance(money, u, 'USD')).toBe(totalMinor);
  });

  it('pays once when the button is pressed twice', async () => {
    const u = user();
    const bill = await service.fetch(u, { billerId: 'fibrelink', reference: ref() });
    const before = fakeBalance(money, u, 'USD');

    const first = await service.pay(stepUp(u), bill.id);
    const second = await service.pay(stepUp(u), bill.id);

    expect(second.entryId).toBe(first.entryId);
    expect(second.replayed).toBe(true);
    const totalMinor = BigInt(Math.round(Number(first.total) * 100));
    expect(before - fakeBalance(money, u, 'USD')).toBe(totalMinor);
  });

  it('emits bill.paid, and it satisfies the P4.1 contract', async () => {
    const u = user();
    const bill = await service.fetch(u, { billerId: 'skyview-tv', reference: ref() });
    await service.pay(stepUp(u), bill.id);

    const [event] = await db.db
      .select()
      .from(outbox)
      .where(sql`${outbox.topic} = ${Topics.bill.paid} AND ${outbox.payload}->>'aggregateId' = ${bill.id}`);

    expect(event, 'no bill.paid event').toBeTruthy();
    expect(validateEvent(Topics.bill.paid, event.payload)).toEqual({ ok: true });
    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    // `amount` is what the biller receives; the platform fee is its own field.
    expect(payload.amount).toBe(bill.amount);
    expect(payload.autopayRuleId).toBeNull();
  });

  it('leaves the bill payable after a failure for want of funds', async () => {
    // The decision this test exists to pin. A P2P send that fails is over — the
    // user starts a new one. A bill is not: it still exists and is still owed,
    // and marking it terminal would leave someone looking at a bill they cannot
    // pay. `failed` is reserved for the biller refusing it.
    const u = user(0n);
    const bill = await service.fetch(u, { billerId: 'metro-power', reference: ref() });

    await expect(service.pay(stepUp(u), bill.id)).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_FUNDS,
    });

    const [row] = await db.db.select().from(bills).where(eq(bills.id, bill.id));
    expect(row?.status).toBe('fetched');

    // The attempt is recorded even though nothing changed, so support can see it.
    const history = await db.db
      .select()
      .from(billStatusHistory)
      .where(eq(billStatusHistory.billId, bill.id));
    expect(history.some((h) => (h.reason ?? '').includes('payment attempt failed'))).toBe(true);

    // And topping up makes it payable, which is the whole point.
    fundFake(money, u, 'USD', 1_000_000_00n);
    const paid = await service.pay(stepUp(u), bill.id);
    expect(paid.status).toBe('paid');
  });

  it('refuses, terminally, a bill the biller says is already settled', async () => {
    const u = user();
    const bill = await service.fetch(u, {
      billerId: 'metro-power',
      reference: ref(BillerGateway.TRIGGERS.ALREADY_PAID),
    });
    expect(bill.status).toBe('fetched');

    await expect(service.pay(stepUp(u), bill.id)).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });

    const [row] = await db.db.select().from(bills).where(eq(bills.id, bill.id));
    expect(row?.status).toBe('failed');
    // Terminal: a second attempt does not reach the biller again.
    await expect(service.pay(stepUp(u), bill.id)).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('refuses a bill that changed between looking and paying', async () => {
    // Simulates the billing period rolling over while the screen was open. The
    // snapshot is last month's bill; charging it would take money for something
    // that no longer exists.
    const u = user();
    const bill = await service.fetch(u, { billerId: 'city-gas', reference: ref() });
    await db.db.update(bills).set({ period: '2020-01' }).where(eq(bills.id, bill.id));

    await expect(service.pay(stepUp(u), bill.id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });

    const [row] = await db.db.select().from(bills).where(eq(bills.id, bill.id));
    expect(row?.status).toBe('expired');
    expect(postingsFor(bill.id)).toHaveLength(0);
  });

  it('will not let one user pay another user’s bill', async () => {
    const owner = user();
    const stranger = user();
    const bill = await service.fetch(owner, { billerId: 'metro-water', reference: ref() });

    // 404 rather than 403, deliberately: a "forbidden" here would confirm that
    // this bill id exists.
    await expect(service.pay(stepUp(stranger), bill.id)).rejects.toThrow(/not found/i);
    expect(postingsFor(bill.id)).toHaveLength(0);
  });

  it('charges the configured platform fee on top of the bill', async () => {
    process.env.BILL_FEE_BPS = '150';
    const withFee = build();
    try {
      const u = user();
      const bill = await withFee.fetch(u, { billerId: 'shield-insurance', reference: ref() });
      const paid = await withFee.pay(stepUp(u), bill.id);

      expect(Number(paid.fee)).toBeGreaterThan(0);
      expect(Number(paid.total)).toBeCloseTo(Number(paid.amount) + Number(paid.fee), 2);

      const codes = postingsFor(bill.id).map((p) => p.account);
      expect(codes).toContain('INCOME:SYSTEM:FEES:BILL:USD');
    } finally {
      process.env.BILL_FEE_BPS = '0';
    }
  });
});

describe('bills — step-up follows the counterparty, not the biller', () => {
  it('asks for confirmation on a reference never paid, and not on the next month', async () => {
    // Paying a *new* consumer number is exactly what a compromised account
    // would do; paying the same electricity bill again is not. Asking every
    // month would teach people to clear step-up reflexively, which is the habit
    // phishing relies on.
    const u = user();
    const r = ref();
    const first = await service.fetch(u, { billerId: 'orbit-telecom', reference: r });

    await expect(
      service.pay({ userId: u, tier: 'tier2', hasStepUp: false }, first.id),
    ).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });

    await service.pay(stepUp(u), first.id);

    // Next month: same reference, new period, no step-up token.
    //
    // Both columns have to move. The fetch key embeds the period, so backdating
    // `period` alone leaves `idempotency_key` naming the current month and the
    // next fetch simply finds the same row — which is what the first version of
    // this test did, and it failed for that reason rather than for the reason
    // it was written to check.
    await db.db
      .update(bills)
      .set({ period: '2000-01', idempotencyKey: `fetch:orbit-telecom:${r}:2000-01` })
      .where(eq(bills.id, first.id));

    const next = await service.fetch(u, { billerId: 'orbit-telecom', reference: r });
    expect(next.id).not.toBe(first.id);

    const paid = await service.pay({ userId: u, tier: 'tier2', hasStepUp: false }, next.id);
    expect(paid.status).toBe('paid');
  });
});

/**
 * Bills were absent from the activity feed until the P4.3 audit.
 *
 * A user could pay an electricity bill and find nothing in their history — the
 * money left the wallet, the bill said paid, and the one screen that answers
 * "where did my money go" did not mention it. Every bills test passed, because
 * none of them asked the feed.
 *
 * It also blocked receipts: the receipt worker resolves a subject through this
 * feed, so a bill receipt would have failed with "Activity not found".
 */
describe('bills — in the activity feed', () => {
  it('shows a paid bill, named by biller and reference', async () => {
    const u = user();
    const r = ref();
    const bill = await service.fetch(u, { billerId: 'metro-power', reference: r });
    await service.pay(stepUp(u), bill.id);

    const feed = await activity.list(u, 20);
    const row = feed.data.find((i) => i.id === bill.id);

    expect(row, 'paid bill missing from the activity feed').toBeTruthy();
    expect(row!.kind).toBe('bill');
    expect(row!.direction).toBe('out');
    // The payee is a company, so the "to" side is a name, as with a bank
    // transfer — and it is the name snapshotted at fetch, not looked up now.
    expect(row!.to.name).toBe('Metro Power');
    expect(row!.counterparty).toBe('Metro Power');
    // The consumer number is what a person recognises the row by.
    expect(row!.note).toBe(r);
    expect(row!.category).toBe('electricity');
    expect(row!.amount).toBe(bill.amount);
  });

  it('does not show a bill that was only looked up', async () => {
    // A lookup is not a movement. A feed listing every reference a user typed
    // would bury the things that actually happened.
    const u = user();
    const bill = await service.fetch(u, { billerId: 'city-gas', reference: ref() });
    const feed = await activity.list(u, 20);
    expect(feed.data.map((i) => i.id)).not.toContain(bill.id);
  });

  it('resolves a paid bill by id, so a receipt can be generated for it', async () => {
    const u = user();
    const bill = await service.fetch(u, { billerId: 'fibrelink', reference: ref() });
    await service.pay(stepUp(u), bill.id);

    const item = await activity.one(u, bill.id);
    expect(item.kind).toBe('bill');
    expect(item.entryId).toBeTruthy();
  });

  it('will not show one user’s bill to another', async () => {
    const owner = user();
    const stranger = user();
    const bill = await service.fetch(owner, { billerId: 'metro-water', reference: ref() });
    await service.pay(stepUp(owner), bill.id);

    await expect(activity.one(stranger, bill.id)).rejects.toThrow(/not found/i);
    const feed = await activity.list(stranger, 20);
    expect(feed.data.map((i) => i.id)).not.toContain(bill.id);
  });
});

describe('bills — history and saved billers', () => {
  it('lists a user’s own bills, newest first, filtered by status', async () => {
    const u = user();
    const a = await service.fetch(u, { billerId: 'metro-power', reference: ref() });
    await service.fetch(u, { billerId: 'city-gas', reference: ref() });
    await service.pay(stepUp(u), a.id);

    const all = await service.history(u, {});
    expect(all.data).toHaveLength(2);

    const paid = await service.history(u, { status: 'paid' });
    expect(paid.data.map((b) => b.id)).toEqual([a.id]);

    const gas = await service.history(u, { category: 'gas' });
    expect(gas.data).toHaveLength(1);
  });

  it('pages without repeating or dropping a bill', async () => {
    const u = user();
    for (let i = 0; i < 5; i++) {
      await service.fetch(u, { billerId: 'metro-power', reference: ref() });
    }
    const first = await service.history(u, { limit: 2 });
    expect(first.data).toHaveLength(2);
    expect(first.meta.hasMore).toBe(true);

    const second = await service.history(u, { limit: 2, cursor: first.meta.nextCursor! });
    const ids = new Set([...first.data, ...second.data].map((b) => b.id));
    expect(ids.size).toBe(4);
  });

  it('saves a biller once, and renames rather than duplicating', async () => {
    const u = user();
    const r = ref();
    await service.save(u, { billerId: 'metro-power', reference: r, nickname: 'Home' });
    await service.save(u, { billerId: 'metro-power', reference: r, nickname: 'Flat' });

    const saved = await service.listSaved(u);
    expect(saved).toHaveLength(1);
    expect(saved[0].nickname).toBe('Flat');
    expect(saved[0].billerName).toBe('Metro Power');
  });

  it('refuses to forget a saved biller belonging to someone else', async () => {
    const owner = user();
    const stranger = user();
    const saved = await service.save(owner, { billerId: 'city-gas', reference: ref() });

    await expect(service.removeSaved(stranger, saved.id)).rejects.toThrow(/not found/i);
    expect(await service.listSaved(owner)).toHaveLength(1);

    await service.removeSaved(owner, saved.id);
    expect(await service.listSaved(owner)).toHaveLength(0);
  });

  it('publishes the sandbox triggers rather than hiding them in the source', () => {
    const directory = service.listBillers();
    expect(directory.length).toBeGreaterThan(0);
    const triggers = directory.find((b) => b.triggers)?.triggers;
    expect(triggers).toBeTruthy();
    expect(Object.keys(triggers!)).toContain(BillerGateway.TRIGGERS.OVERDUE);
  });

  it('filters the directory by category', () => {
    const electricity = service.listBillers('electricity');
    expect(electricity.length).toBeGreaterThan(0);
    expect(electricity.every((b) => b.category === 'electricity')).toBe(true);
  });
});
