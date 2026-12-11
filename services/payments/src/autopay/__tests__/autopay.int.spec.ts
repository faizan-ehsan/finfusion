import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { KycClient } from '../../clients/kyc.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { BillerGateway } from '../../bills/biller.gateway.js';
import { BillsService } from '../../bills/bills.service.js';
import { AutopayService } from '../autopay.service.js';
import { autopayRules, autopayRuns, billReminders, bills, outbox, savedBillers } from '../../db/schema.js';
import {
  closePaymentsDb,
  fakeBalance,
  fundFake,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeKyc,
  startFakeMoney,
  type FakeKyc,
  type FakeMoney,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

let db: PaymentsDb;
let money: FakeMoney;
let kyc: FakeKyc;
let autopay: AutopayService;
let billsSvc: BillsService;
const gateway = new BillerGateway();

function build(): { autopay: AutopayService; bills: BillsService } {
  const moneyClient = new MoneyClient();
  const metrics = paymentsMetrics();
  const risk = new RiskService(db, moneyClient, metrics);
  const bills = new BillsService(db, gateway, moneyClient, risk, metrics);
  return {
    bills,
    autopay: new AutopayService(db, gateway, bills, moneyClient, risk, new KycClient()),
  };
}

beforeAll(async () => {
  money = await startFakeMoney();
  kyc = await startFakeKyc();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
  process.env.STEP_UP_USD_THRESHOLD = '1000000';
  process.env.VELOCITY_MAX_SENDS_PER_HOUR = '500';
  process.env.BILL_FEE_BPS = '0';
  process.env.AUTOPAY_MAX_ATTEMPTS = '2';
  process.env.AUTOPAY_RETRY_BASE_SECONDS = '1';
  process.env.AUTOPAY_PAUSE_AFTER_FAILURES = '2';
  process.env.AUTOPAY_MAX_CAP_USD = '2000';
  process.env.BILL_REMINDER_DAYS_BEFORE = '3';

  const built = build();
  autopay = built.autopay;
  billsSvc = built.bills;
}, 60_000);

afterAll(async () => {
  await money.close();
  await kyc.close();
  await closePaymentsDb();
});

/**
 * Take every pre-existing rule and saved biller out of the runner's way.
 *
 * `runDue()` and `sendDueReminders()` both scan the whole table, exactly as
 * they do in production, and the dev database accumulates rows from every
 * previous run. This is the lesson P4.3 paid for on the scheduler: a queue the
 * test does not own produces failures that look like flakiness and are not.
 *
 * Pushed out rather than nulled — `autopay_active_has_next_check` requires an
 * active rule to know when it is next examined, and that constraint is right.
 */
beforeEach(async () => {
  kyc.down.value = false;
  await db.db.execute(
    sql`UPDATE payments.autopay_rules SET next_check_at = now() + interval '10 years' WHERE status = 'active'`,
  );
  // Reminders iterate saved billers directly and have no queue field, so the
  // rows themselves have to go.
  await db.db.execute(sql`DELETE FROM payments.saved_billers`);
});

let n = 0;

/**
 * A distinct 14-digit consumer number, ending in a suffix that is not a trigger
 * unless one is asked for.
 *
 * The counter goes in the *middle*. An earlier version appended it and then
 * truncated to a fixed width, which sliced the counter straight off again — so
 * every call in the same millisecond returned the identical reference, and
 * `refBetween` searched four hundred copies of one bill before giving up. A
 * generator that silently stops generating is worth being careful about.
 */
const ref = (suffix = '1234') =>
  `04${String(n++).padStart(4, '0')}${String(Date.now()).slice(-4)}${suffix}`;
const key = () => `ap-${Date.now()}-${n++}-${Math.random().toString(36).slice(2)}`;

function user(fund = 1_000_000_00n, tier = 'tier2'): string {
  const id = newUserId();
  fundFake(money, id, 'USD', fund);
  kyc.tiers.set(id, tier);
  return id;
}

const withStepUp = (id: string, tier = 'tier2') => ({
  userId: id,
  tier,
  hasStepUp: true,
  idempotencyKey: key(),
});

/**
 * A reference whose bill lands inside a range, found by trying references.
 *
 * The simulator is deterministic per reference, so this is a search over a
 * fixed function rather than a retry loop over something flaky — the same
 * reference always gives the same bill on every machine.
 *
 * It exists because the first version of these tests derived a cap *from* the
 * bill (`bill + 10`), which for an expensive category produced caps above the
 * $2000 ceiling and made four tests fail on rule creation rather than on the
 * thing they were testing. Choosing the bill to fit the cap is the right way
 * round: the cap is the fixed constraint here.
 *
 * Throws rather than returning null, so a range nothing satisfies fails loudly
 * instead of quietly skipping the assertions that follow.
 */
function refBetween(billerId: string, minMinor: bigint, maxMinor: bigint): string {
  for (let i = 0; i < 400; i++) {
    const candidate = ref();
    const bill = gateway.fetch(billerId, candidate);
    const total = bill.amountMinor + bill.surchargeMinor;
    if (total >= minMinor && total <= maxMinor) return candidate;
  }
  throw new Error(`no ${billerId} reference produced a bill in [${minMinor}, ${maxMinor}]`);
}

/**
 * A reference whose bill falls due late enough in the month that a test can
 * move `now` backwards a few days without leaving the billing period.
 *
 * The simulator derives the period — and therefore the whole bill — from the
 * `now` it is given. So "three days before it is due" is only the same bill if
 * three days earlier is still the same month. A reference due on the 2nd,
 * rewound by two days, produces *last month's* bill with a different amount and
 * a different due date, and the test then measures something it did not mean
 * to. That is what made the first version of the reminder tests disagree with
 * themselves.
 */
function refDueAfter(billerId: string, dayOfMonth: number): string {
  for (let i = 0; i < 400; i++) {
    const candidate = ref();
    if (gateway.fetch(billerId, candidate).dueDate.getUTCDate() >= dayOfMonth) return candidate;
  }
  throw new Error(`no ${billerId} reference falls due after day ${dayOfMonth}`);
}

/** Makes a rule due now, the way the passage of time would. */
async function makeDue(ruleId: string): Promise<void> {
  await db.db
    .update(autopayRules)
    .set({ nextCheckAt: new Date(Date.now() - 1000) })
    .where(eq(autopayRules.id, ruleId));
}

async function ruleRow(id: string) {
  const [row] = await db.db.select().from(autopayRules).where(eq(autopayRules.id, id));
  return row;
}

async function runsFor(ruleId: string) {
  return db.db.select().from(autopayRuns).where(eq(autopayRuns.ruleId, ruleId));
}

async function eventsFor(topic: string, userId: string) {
  return db.db
    .select()
    .from(outbox)
    .where(sql`${outbox.topic} = ${topic} AND ${outbox.payload}->'payload'->>'userId' = ${userId}`);
}

describe('autopay — creating a rule', () => {
  it('demands step-up, because nobody is present when it runs', async () => {
    // Without this, "create a rule that fires in a minute" is a way to spend
    // money that a single payment of the same size would have challenged.
    const u = user();
    await expect(
      autopay.create(
        { userId: u, tier: 'tier2', hasStepUp: false, idempotencyKey: key() },
        { billerId: 'metro-power', reference: ref(), maxAmount: '200.00' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });
  });

  it('creates an active rule that is due immediately', async () => {
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: ref(),
      maxAmount: '200.00',
    });
    expect(rule.status).toBe('active');
    expect(rule.maxAmount).toBe('200.00');
    expect(rule.billerName).toBe('Metro Power');
    // A rule created today should notice today's bill, not wait out an interval.
    expect(rule.nextCheckAt).toBeTruthy();
  });

  it('replays an identical creation rather than making a second rule', async () => {
    const u = user();
    const ctx = withStepUp(u);
    const r = ref();
    const a = await autopay.create(ctx, { billerId: 'city-gas', reference: r, maxAmount: '100.00' });
    const b = await autopay.create(ctx, { billerId: 'city-gas', reference: r, maxAmount: '100.00' });
    expect(b.id).toBe(a.id);
  });

  it('refuses a second rule for the same billed account', async () => {
    // Two rules on one consumer number would race for the same bill every
    // month, and the loser's failure would look like a bug.
    const u = user();
    const r = ref();
    await autopay.create(withStepUp(u), { billerId: 'metro-power', reference: r, maxAmount: '50.00' });
    await expect(
      autopay.create(withStepUp(u), { billerId: 'metro-power', reference: r, maxAmount: '80.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });

  it('lets the account be re-used after the rule is cancelled', async () => {
    const u = user();
    const r = ref();
    const first = await autopay.create(withStepUp(u), {
      billerId: 'city-gas',
      reference: r,
      maxAmount: '50.00',
    });
    await autopay.cancel(u, first.id);
    const second = await autopay.create(withStepUp(u), {
      billerId: 'city-gas',
      reference: r,
      maxAmount: '50.00',
    });
    expect(second.id).not.toBe(first.id);
  });

  it('refuses a cap above the standing ceiling', async () => {
    // A ceiling that does not move with verification level: agreeing in advance
    // to pay whatever a bill says deserves a bound nobody can raise.
    await expect(
      autopay.create(withStepUp(user()), {
        billerId: 'metro-power',
        reference: ref(),
        maxAmount: '9000.00',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('refuses a cap above what a single payment would be allowed', async () => {
    // tier0 caps a single payment at $200, so a $500 standing authorisation
    // must not be creatable — the rule cannot be a way around the tier.
    await expect(
      autopay.create(
        { userId: user(), tier: 'tier0', hasStepUp: true, idempotencyKey: key() },
        { billerId: 'metro-power', reference: ref(), maxAmount: '500.00' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.LIMIT_EXCEEDED });
  });

  it('refuses a zero or negative cap', async () => {
    await expect(
      autopay.create(withStepUp(user()), {
        billerId: 'metro-power',
        reference: ref(),
        maxAmount: '0.00',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });
});

describe('autopay — changing a rule', () => {
  it('needs step-up to raise the cap, but not to lower it', async () => {
    // Raising it is a new authorisation to spend more, which is what a
    // compromised session wants. Lowering it can only reduce exposure.
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: ref(),
      maxAmount: '200.00',
    });

    const noStepUp = { userId: u, tier: 'tier2', hasStepUp: false };
    await expect(autopay.update(noStepUp, rule.id, { maxAmount: '400.00' })).rejects.toMatchObject({
      code: ErrorCode.STEP_UP_REQUIRED,
    });

    const lowered = await autopay.update(noStepUp, rule.id, { maxAmount: '50.00' });
    expect(lowered.maxAmount).toBe('50.00');
  });

  it('takes a disabled rule out of the queue and puts it back on enable', async () => {
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'city-gas',
      reference: ref(),
      maxAmount: '100.00',
    });
    const ctx = { userId: u, tier: 'tier2', hasStepUp: true };

    const off = await autopay.update(ctx, rule.id, { enabled: false });
    expect(off.status).toBe('paused');
    expect(off.nextCheckAt).toBeNull();

    const on = await autopay.update(ctx, rule.id, { enabled: true });
    expect(on.status).toBe('active');
    expect(on.nextCheckAt).toBeTruthy();
    // Re-enabling forgives the streak, or a rule paused after two failures
    // would pause again on its next single one and look unfixed.
    expect(on.consecutiveFailures).toBe(0);
  });

  it('will not show or change another user’s rule', async () => {
    const owner = user();
    const stranger = user();
    const rule = await autopay.create(withStepUp(owner), {
      billerId: 'metro-power',
      reference: ref(),
      maxAmount: '100.00',
    });
    await expect(autopay.get(stranger, rule.id)).rejects.toThrow(/not found/i);
    await expect(
      autopay.update({ userId: stranger, tier: 'tier2', hasStepUp: true }, rule.id, {
        enabled: false,
      }),
    ).rejects.toThrow(/not found/i);
  });
});

describe('autopay — the cap is enforced on the server', () => {
  it('pays a bill inside the cap and stamps the rule on it', async () => {
    const u = user();
    const r = refBetween('metro-power', 100_00n, 1_500_00n);

    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });
    const before = fakeBalance(money, u, 'USD');
    await makeDue(rule.id);

    const out = await autopay.runDue();
    expect(out.paid).toBe(1);

    const [bill] = await db.db.select().from(bills).where(eq(bills.reference, r));
    expect(bill?.status).toBe('paid');
    // The event contract makes this nullable precisely so a consumer can tell
    // "a person paid this" from "a rule did".
    expect(bill?.autopayRuleId).toBe(rule.id);
    expect(before - fakeBalance(money, u, 'USD')).toBeGreaterThan(0n);

    const [event] = await eventsFor(Topics.bill.paid, u);
    expect(validateEvent(Topics.bill.paid, event.payload)).toEqual({ ok: true });
    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(payload.autopayRuleId).toBe(rule.id);
  });

  it('refuses a bill above the cap, and does not treat that as a failure', async () => {
    // The case the feature exists for: a utility billing far more than usual.
    // Refusing is the rule working, so it must not count toward the pause
    // threshold — otherwise the one protection the user set up switches itself
    // off for doing its job.
    const u = user();
    const r = ref();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'crescent-university', // the expensive category
      reference: r,
      maxAmount: '1.00',
      payDaysBefore: 28,
    });
    const before = fakeBalance(money, u, 'USD');
    await makeDue(rule.id);

    const out = await autopay.runDue();
    expect(out.skipped).toBe(1);
    expect(fakeBalance(money, u, 'USD')).toBe(before);

    const runs = await runsFor(rule.id);
    expect(runs[0]?.status).toBe('skipped');
    expect(runs[0]?.reason).toMatch(/above your/i);

    const row = await ruleRow(rule.id);
    expect(row.consecutiveFailures).toBe(0);
    expect(row.status).toBe('active');

    const [event] = await eventsFor(Topics.bill.autopayFailed, u);
    expect(validateEvent(Topics.bill.autopayFailed, event.payload)).toEqual({ ok: true });
    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(payload.reason).toBe('over_cap');
    expect(payload.paused).toBe(false);
  });

  it('counts the platform fee against the cap', async () => {
    // A cap is a statement about money leaving the wallet. Excluding our own
    // fee would let a payment exceed the number the user set by exactly it.
    process.env.BILL_FEE_BPS = '10000'; // 100%, so the fee cannot be rounded away
    const withFee = build().autopay;
    try {
      const u = user();
      const r = refBetween('metro-power', 50_00n, 400_00n);
      const preview = gateway.fetch('metro-power', r);
      const billMajor = Number(preview.amountMinor + preview.surchargeMinor) / 100;
      // A cap the bill alone fits under, but the bill plus a 100% fee does not.
      const cap = (billMajor + 1).toFixed(2);

      const rule = await withFee.create(withStepUp(u), {
        billerId: 'metro-power',
        reference: r,
        maxAmount: cap,
        payDaysBefore: 28,
      });
      await makeDue(rule.id);
      const out = await withFee.runDue();
      expect(out.skipped).toBe(1);
    } finally {
      process.env.BILL_FEE_BPS = '0';
    }
  });
});

describe('autopay — paying twice is impossible', () => {
  it('pays one billing period once, however many times the runner wakes', async () => {
    const u = user();
    const r = refBetween('metro-power', 100_00n, 1_500_00n);
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });
    const before = fakeBalance(money, u, 'USD');

    for (let i = 0; i < 4; i++) {
      await makeDue(rule.id);
      await autopay.runDue();
    }

    const runs = await runsFor(rule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('succeeded');

    // And the ledger agrees: one entry, one debit.
    const [bill] = await db.db.select().from(bills).where(eq(bills.reference, r));
    const posted = money.ledger.received.filter((e) => e.idempotencyKey === `bill:${bill.id}`);
    expect(posted.length).toBeGreaterThan(0);
    const total = BigInt(bill.amountMinor) + BigInt(bill.surchargeMinor);
    expect(before - fakeBalance(money, u, 'USD')).toBe(total);
  });

  it('does not pay before the rule says to', async () => {
    const u = user();
    const r = refBetween('metro-power', 100_00n, 1_500_00n);
    const preview = gateway.fetch('metro-power', r);
    // Zero days before due: only on the due date itself, which for a bill due
    // later this month has not arrived.
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '1900.00',
      payDaysBefore: 0,
    });
    const before = fakeBalance(money, u, 'USD');
    await makeDue(rule.id);
    await autopay.runDue();

    const runs = await runsFor(rule.id);
    if (preview.dueDate.getTime() > Date.now()) {
      // The period is claimed and a wake-up time recorded, but nothing is paid.
      expect(runs[0]?.status).toBe('pending');
      expect(runs[0]?.nextAttemptAt).toBeTruthy();
      expect(fakeBalance(money, u, 'USD')).toBe(before);
    } else {
      // A reference whose due day has already passed this month: it should have
      // paid. Asserted rather than skipped, so this branch cannot go untested.
      expect(runs[0]?.status).toBe('succeeded');
    }
  });
});

describe('autopay — when it cannot pay', () => {
  it('retries within the period after insufficient funds, and says so at once', async () => {
    // Bounded below the cap on purpose: an unbounded reference can produce a
    // bill over the $2000 limit, and the run would then be skipped for being
    // over cap rather than failing for want of funds — a green-looking test of
    // the wrong branch.
    const u = user(0n);
    const r = refBetween('metro-power', 100_00n, 1_500_00n);
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });
    await makeDue(rule.id);
    await autopay.runDue();

    let runs = await runsFor(rule.id);
    expect(runs[0]?.status).toBe('pending');
    expect(runs[0]?.attempts).toBe(1);

    // Told immediately, not only after the retries are spent: "top up and we
    // will try again" is actionable now.
    const events = await eventsFor(Topics.bill.autopayFailed, u);
    expect(events).toHaveLength(1);
    const payload = (events[0].payload as { payload: Record<string, unknown> }).payload;
    expect(payload.reason).toBe('insufficient_funds');
    expect(payload.paused).toBe(false);

    // Topping up and waiting for the retry pays it.
    fundFake(money, u, 'USD', 1_000_000_00n);
    await db.db
      .update(autopayRuns)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(autopayRuns.ruleId, rule.id));
    await makeDue(rule.id);
    await autopay.runDue();

    runs = await runsFor(rule.id);
    expect(runs[0]?.status).toBe('succeeded');
  });

  it('gives up on a period after the configured attempts', async () => {
    const u = user(0n);
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: refBetween('metro-power', 100_00n, 1_500_00n),
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });

    for (let i = 0; i < 3; i++) {
      await db.db
        .update(autopayRuns)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(autopayRuns.ruleId, rule.id));
      await makeDue(rule.id);
      await autopay.runDue();
    }

    const runs = await runsFor(rule.id);
    expect(runs[0]?.status).toBe('failed');
    expect(runs[0]?.attempts).toBeGreaterThanOrEqual(2);
  });

  it('pauses itself after repeated failed periods, and says that too', async () => {
    // A rule against an account that plainly cannot pay should stop and say so,
    // not retry monthly forever while the user believes it is handled.
    const u = user(0n);
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: refBetween('metro-power', 100_00n, 1_500_00n),
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });

    // Two exhausted periods. The period is part of the run key, so the second
    // needs a different one — which is what a new month is.
    //
    // Only `next_check_at` is reset between runs, and only while the rule is
    // still active. An earlier version also forced `status: 'active'`, which
    // reset the very pause the test was waiting for and made it fail with the
    // rule looking healthy — the test undoing the behaviour it asserted.
    for (const period of ['2000-01', '2000-02']) {
      for (let i = 0; i < Number(process.env.AUTOPAY_MAX_ATTEMPTS); i++) {
        await db.db
          .update(autopayRuns)
          .set({ nextAttemptAt: new Date(Date.now() - 1000) })
          .where(eq(autopayRuns.ruleId, rule.id));
        await db.db
          .update(autopayRules)
          .set({ nextCheckAt: new Date(Date.now() - 1000) })
          .where(sql`${autopayRules.id} = ${rule.id} AND ${autopayRules.status} = 'active'`);
        await autopay.runDue();
      }
      // Backdate only the run just exhausted. Updating every row for the rule
      // would rename the already-backdated one too and collide on
      // `autopay_runs_period_uq` — which is the index doing its job, and was
      // how this test found its own bug.
      await db.db
        .update(autopayRuns)
        .set({ period })
        .where(sql`${autopayRuns.ruleId} = ${rule.id} AND ${autopayRuns.period} NOT LIKE '2000-%'`);
    }

    const row = await ruleRow(rule.id);
    expect(row.status).toBe('paused');
    // A paused rule must not sit in the queue — the constraint allows null here
    // and the runner must not put it back.
    expect(row.nextCheckAt).toBeNull();

    const events = await eventsFor(Topics.bill.autopayFailed, u);
    expect(events.some((e) => (e.payload as never as { payload: { paused: boolean } }).payload.paused)).toBe(
      true,
    );
  });

  it('skips a bill the biller says was already settled, and forgives the streak', async () => {
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: ref(BillerGateway.TRIGGERS.ALREADY_PAID),
      maxAmount: '2000.00',
      payDaysBefore: 28,
    });
    await db.db
      .update(autopayRules)
      .set({ consecutiveFailures: 1 })
      .where(eq(autopayRules.id, rule.id));
    await makeDue(rule.id);

    const before = fakeBalance(money, u, 'USD');
    const out = await autopay.runDue();

    expect(out.skipped).toBe(1);
    expect(fakeBalance(money, u, 'USD')).toBe(before);
    const runs = await runsFor(rule.id);
    expect(runs[0]?.status).toBe('skipped');
    // Somebody paid it — the account is healthy, so a month of manual payments
    // must not accumulate toward pausing the rule.
    expect((await ruleRow(rule.id)).consecutiveFailures).toBe(0);
  });

  it('leaves a paused rule alone', async () => {
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'city-gas',
      reference: ref(),
      maxAmount: '2000.00',
    });
    await autopay.update({ userId: u, tier: 'tier2', hasStepUp: true }, rule.id, { enabled: false });
    // Even if something puts a due date on it, status is what the query filters.
    await db.db
      .update(autopayRules)
      .set({ nextCheckAt: new Date(Date.now() - 1000) })
      .where(eq(autopayRules.id, rule.id));

    const out = await autopay.runDue();
    expect(out.paid + out.skipped + out.failed).toBe(0);
    expect(await runsFor(rule.id)).toHaveLength(0);
  });
});

/**
 * The per-period outcome log is what screen 38 shows to answer "why did my
 * electricity bill not get paid". A rule that silently declines and cannot say
 * why is worse than one that fails loudly, so the reason has to survive all the
 * way to this endpoint.
 */
describe('autopay — the run log', () => {
  it('records each period with a reason a person can read', async () => {
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'crescent-university', // reliably above a small cap
      reference: ref(),
      maxAmount: '1.00',
      payDaysBefore: 28,
    });
    await makeDue(rule.id);
    await autopay.runDue();

    const log = await autopay.runs(u, rule.id);
    expect(log).toHaveLength(1);
    expect(log[0].status).toBe('skipped');
    // Not "skipped" — the number and the limit, so the user knows what to change.
    expect(log[0].reason).toMatch(/above your .* limit/i);
    expect(log[0].period).toMatch(/^\d{4}-\d{2}$/);
    expect(log[0].occurredAt).toBeTruthy();
  });

  it('returns newest period first', async () => {
    const u = user();
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'crescent-university',
      reference: ref(),
      maxAmount: '1.00',
      payDaysBefore: 28,
    });
    await makeDue(rule.id);
    await autopay.runDue();
    // Backdate the first period, then produce a second one.
    await db.db.update(autopayRuns).set({ period: '2001-01' }).where(eq(autopayRuns.ruleId, rule.id));
    await makeDue(rule.id);
    await autopay.runDue();

    const log = await autopay.runs(u, rule.id);
    expect(log.length).toBe(2);
    expect(log[0].period > log[1].period).toBe(true);
  });

  it('will not show one user’s run log to another', async () => {
    const owner = user();
    const stranger = user();
    const rule = await autopay.create(withStepUp(owner), {
      billerId: 'city-gas',
      reference: ref(),
      maxAmount: '100.00',
    });
    await expect(autopay.runs(stranger, rule.id)).rejects.toThrow(/not found/i);
  });
});

describe('autopay — the tier is read at run time, not assumed', () => {
  it('lets a verified user auto-pay above the tier0 ceiling', async () => {
    // The bug this exists to prevent: an unattended run with no token was judged
    // at tier0, whose $200 per-payment limit refuses most electricity bills —
    // so auto-pay would simply appear not to work for anybody.
    const u = user(1_000_000_00n, 'tier2');
    // Above tier0's $200 single-payment ceiling, below the $2000 rule ceiling.
    const r = refBetween('metro-power', 400_00n, 1_500_00n);
    const preview = gateway.fetch('metro-power', r);
    expect(Number(preview.amountMinor + preview.surchargeMinor) / 100).toBeGreaterThan(200);

    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });
    await makeDue(rule.id);

    const out = await autopay.runDue();
    expect(out.paid).toBe(1);
  });

  it('falls back to tier0 when the KYC service is unreachable', async () => {
    // An unavailable limit check is not a passed limit check.
    const u = user(1_000_000_00n, 'tier2');
    const r = refBetween('metro-power', 400_00n, 1_500_00n);
    const rule = await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '1900.00',
      payDaysBefore: 28,
    });
    kyc.down.value = true;
    await makeDue(rule.id);

    const out = await autopay.runDue();
    expect(out.paid).toBe(0);
    expect(out.failed).toBe(1);
    const [event] = await eventsFor(Topics.bill.autopayFailed, u);
    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(payload.reason).toBe('limit_exceeded');
  });
});

describe('bill reminders', () => {
  async function save(userId: string, billerId: string, reference: string): Promise<void> {
    await db.db.insert(savedBillers).values({ userId, billerId, reference });
  }

  it('reminds about a saved bill that is nearly due, once', async () => {
    const u = user();
    const r = refDueAfter('metro-power', 10);
    const bill = gateway.fetch('metro-power', r);
    await save(u, 'metro-power', r);

    // A moment three days before the due date, so the bill is inside the window.
    const now = new Date(bill.dueDate.getTime() - 2 * 24 * 60 * 60 * 1000);

    expect(await autopay.sendDueReminders(now)).toBe(1);
    // A timer that retries is exactly what P3 established one does. The unique
    // index is what makes the second call send nothing.
    expect(await autopay.sendDueReminders(now)).toBe(0);

    const sent = await db.db.select().from(billReminders).where(eq(billReminders.userId, u));
    expect(sent).toHaveLength(1);

    const [event] = await eventsFor(Topics.bill.dueReminder, u);
    expect(validateEvent(Topics.bill.dueReminder, event.payload)).toEqual({ ok: true });
    const payload = (event.payload as { payload: Record<string, unknown> }).payload;
    expect(payload.billerName).toBe('Metro Power');
    expect(Number(payload.daysUntilDue)).toBeLessThanOrEqual(3);
  });

  it('says nothing about a bill that is not due yet', async () => {
    const u = user();
    const r = refDueAfter('metro-power', 10);
    const bill = gateway.fetch('metro-power', r);
    await save(u, 'metro-power', r);
    // The first of the same month: still this billing period, so the same bill,
    // but at least nine days before it is due and well outside the window.
    const early = new Date(
      Date.UTC(bill.dueDate.getUTCFullYear(), bill.dueDate.getUTCMonth(), 1, 12),
    );
    expect(await autopay.sendDueReminders(early)).toBe(0);
  });

  it('says nothing when an active rule already covers the account', async () => {
    // Reminding someone about a bill that is already handled automatically is
    // the kind of message that teaches people to ignore the channel.
    const u = user();
    const r = refDueAfter('metro-power', 10);
    const bill = gateway.fetch('metro-power', r);
    await save(u, 'metro-power', r);
    await autopay.create(withStepUp(u), {
      billerId: 'metro-power',
      reference: r,
      maxAmount: '2000.00',
    });

    const now = new Date(bill.dueDate.getTime() - 2 * 24 * 60 * 60 * 1000);
    expect(await autopay.sendDueReminders(now)).toBe(0);
  });

  it('says nothing about a bill already paid from the app', async () => {
    const u = user();
    const r = refDueAfter('metro-power', 10);
    const bill = gateway.fetch('metro-power', r);
    await save(u, 'metro-power', r);

    const fetched = await billsSvc.fetch(u, { billerId: 'metro-power', reference: r });
    await billsSvc.pay({ userId: u, tier: 'tier2', hasStepUp: true }, fetched.id);

    const now = new Date(bill.dueDate.getTime() - 2 * 24 * 60 * 60 * 1000);
    expect(await autopay.sendDueReminders(now)).toBe(0);
  });

  it('creates no bill rows or fetch events of its own', async () => {
    // A reminder is us looking, not the user. Fabricating activity in somebody's
    // history because a job ran is the kind of thing that makes a feed
    // untrustworthy.
    const u = user();
    const r = refDueAfter('metro-power', 10);
    const bill = gateway.fetch('metro-power', r);
    await save(u, 'metro-power', r);

    const now = new Date(bill.dueDate.getTime() - 2 * 24 * 60 * 60 * 1000);
    await autopay.sendDueReminders(now);

    const rows = await db.db.select().from(bills).where(eq(bills.reference, r));
    expect(rows).toHaveLength(0);
    expect(await eventsFor(Topics.bill.fetched, u)).toHaveLength(0);
  });
});
