import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, eventEnvelopeSchema, validateEvent } from '@finfusion/events';
import { MoneyClient } from '../../clients/money.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { RiskService } from '../../policy/risk.service.js';
import { P2pService } from '../../p2p/p2p.service.js';
import { SchedulesService } from '../schedules.service.js';
import { occurrenceKey } from '../recurrence.js';
import { outbox, payments, scheduledPayments, scheduledRuns } from '../../db/schema.js';
import {
  closePaymentsDb,
  fundFake,
  newUserId,
  paymentsMetrics,
  paymentsDb,
  startFakeMoney,
  startFakeProfile,
  type FakeMoney,
  type FakeProfile,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

let db: PaymentsDb;
let money: FakeMoney;
let profile: FakeProfile;

function services() {
  const moneyClient = new MoneyClient();
  const profileClient = new ProfileClient();
  const metrics = paymentsMetrics();
  const risk = new RiskService(db, moneyClient, metrics);
  const p2p = new P2pService(db, moneyClient, profileClient, risk, metrics);
  return {
    schedules: new SchedulesService(db, moneyClient, profileClient, p2p, risk, metrics),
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
  process.env.P2P_FEE_BPS = '0';
  process.env.SCHEDULE_MAX_ATTEMPTS = '3';
  process.env.SCHEDULE_RETRY_BASE_SECONDS = '60';
  process.env.SCHEDULE_PAUSE_AFTER_FAILURES = '2';
}, 60_000);

afterAll(async () => {
  await money.close();
  await profile.close();
  await closePaymentsDb();
});

beforeEach(() => {
  money.ledger.failNext.count = 0;
});

/**
 * Take every schedule that already exists off the queue before each test.
 *
 * `runDue()` does what it does in production: selects due schedules from the
 * whole table, capped at 100. That is correct behaviour and this suite should
 * not pretend otherwise — but the dev database accumulates schedules from every
 * previous run, and a *daily* schedule executed yesterday has `next_run_at` set
 * to a time that is now in the past. So the first suite run of any new day finds
 * several hundred leftovers due, `runDue()` takes an arbitrary hundred of them,
 * and the schedule the test just created is not necessarily among them.
 *
 * The symptom was seven failures in one full-suite run and none on the next
 * four, which reads like flakiness and is not: it is a queue the test does not
 * own. Reproduced deterministically by making 150 leftovers due and running this
 * file alone — it failed identically, with no concurrency anywhere.
 *
 * Same shape, and the same fix, as the `next_advance_at = NULL` guard in
 * `transfers.int.spec.ts` — except that nulling is not available here.
 * `schedules_active_has_next_run` requires an active schedule to know when it
 * next runs, and the constraint is right: a schedule with no next run is one
 * nobody would notice had stopped. So the leftovers are pushed out of the
 * window instead. They stay readable for anything asserting on history; they
 * simply stop being due.
 *
 * (The first version of this hook did try to null them, and all 23 tests failed
 * on the constraint rather than one — which is the useful way for a bad idea to
 * fail.)
 *
 * Pending *runs* are pushed out for the same reason — the retry branch of
 * `runDue()` has the identical shape — and every test that exercises retries
 * creates its own run after this hook.
 */
beforeEach(async () => {
  await db.db.execute(
    sql`UPDATE payments.scheduled_payments SET next_run_at = now() + interval '10 years'`,
  );
  await db.db.execute(sql`
    UPDATE payments.scheduled_runs SET next_attempt_at = now() + interval '10 years'
     WHERE status = 'pending' AND next_attempt_at IS NOT NULL
  `);
});

let seq = 0;
const key = (p: string) => `sc-${p}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2)}`;

function user(fund = 100_000_00n) {
  const id = newUserId();
  const tag = `s${Math.random().toString(36).slice(2, 10)}`;
  profile.handles.set(`@${tag}`, id);
  profile.names.set(id, `User ${tag}`);
  fundFake(money, id, 'USD', fund);
  return { id, tag, handle: `@${tag}` };
}

const ctx = (userId: string, over: Record<string, unknown> = {}) => ({
  userId,
  tier: 'business' as string | undefined,
  hasStepUp: true,
  idempotencyKey: key('ctx'),
  ...over,
});

const available = (userId: string) =>
  money.ledger.balances.get(`LIABILITY:USER:${userId}:USD:AVAILABLE`) ?? 0n;

/** Pulls every pending run's backoff into the past, so the retry is due now. */
async function elapseBackoff(scheduleId: string) {
  await db.db
    .update(scheduledRuns)
    .set({ nextAttemptAt: new Date(Date.now() - 1000) })
    .where(and(eq(scheduledRuns.scheduleId, scheduleId), eq(scheduledRuns.status, 'pending')));
}

/** A schedule already due, so `runDue()` picks it up without waiting. */
async function dueNow(scheduleId: string, at = new Date(Date.now() - 1000)) {
  await db.db
    .update(scheduledPayments)
    .set({ nextRunAt: at })
    .where(eq(scheduledPayments.id, scheduleId));
  return at;
}

describe('Creating a schedule', () => {
  it('stores the instruction and computes the first run', async () => {
    const { schedules } = services();
    const me = user();
    const landlord = user();

    const schedule = await schedules.create(ctx(me.id), {
      to: landlord.handle,
      asset: 'USD',
      amount: '1200.00',
      freq: 'monthly',
      dayOfMonth: 1,
      timezone: 'Asia/Karachi',
      name: 'Rent',
    });

    expect(schedule.status).toBe('active');
    expect(schedule.amount).toBe('1200.00');
    expect(schedule.summary).toBe('Monthly on the 1st at 09:00');
    expect(schedule.nextRunAt).toBeTruthy();
    expect(new Date(schedule.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('refuses a schedule that could never run', async () => {
    const { schedules } = services();
    const me = user();
    const other = user();
    // Better to refuse than to store something that silently never fires while
    // the user believes their rent is handled.
    await expect(
      schedules.create(ctx(me.id), {
        to: other.handle,
        asset: 'USD',
        amount: '10.00',
        freq: 'monthly',
        dayOfMonth: 1,
        timezone: 'UTC',
        startAt: new Date(Date.now() + 86_400_000).toISOString(),
        endAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('refuses to schedule a payment to yourself', async () => {
    const { schedules } = services();
    const me = user();
    await expect(
      schedules.create(ctx(me.id), {
        to: me.handle,
        asset: 'USD',
        amount: '10.00',
        freq: 'daily',
        timezone: 'UTC',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('demands step-up at creation, because nobody is present when it runs', async () => {
    process.env.STEP_UP_USD_THRESHOLD = '100';
    try {
      const { schedules } = services();
      const me = user();
      const other = user();
      // Otherwise "schedule it for a minute from now" is a way around the
      // prompt a single send of this size would face.
      await expect(
        schedules.create(ctx(me.id, { hasStepUp: false }), {
          to: other.handle,
          asset: 'USD',
          amount: '500.00',
          freq: 'monthly',
          dayOfMonth: 1,
          timezone: 'UTC',
        }),
      ).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });
    } finally {
      process.env.STEP_UP_USD_THRESHOLD = '1000000';
    }
  });

  it('replays an identical creation rather than making a second schedule', async () => {
    const { schedules } = services();
    const me = user();
    const other = user();
    const k = key('idem');
    const body = {
      to: other.handle,
      asset: 'USD',
      amount: '10.00',
      freq: 'daily' as const,
      timezone: 'UTC',
    };

    const first = await schedules.create(ctx(me.id, { idempotencyKey: k }), body);
    const second = await schedules.create(ctx(me.id, { idempotencyKey: k }), body);
    expect(second.id).toBe(first.id);

    const rows = await db.db
      .select()
      .from(scheduledPayments)
      .where(and(eq(scheduledPayments.userId, me.id), eq(scheduledPayments.idempotencyKey, k)));
    expect(rows).toHaveLength(1);
  });
});

describe('Execution', () => {
  it('pays when due and moves to the next occurrence', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const before = available(payee.id);

    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '50.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    const at = await dueNow(schedule.id);

    const result = await schedules.runDue();
    expect(result.executed).toBe(1);
    expect(available(payee.id) - before).toBe(50_00n);

    const after = await schedules.view(me.id, schedule.id);
    expect(after.occurrences).toBe(1);
    expect(after.lastRunAt).toBeTruthy();
    expect(new Date(after.nextRunAt!).getTime()).toBeGreaterThan(at.getTime());
  });

  it('records the run with the payment it produced', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '25.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await dueNow(schedule.id);
    await schedules.runDue();

    const { data } = await schedules.runs(me.id, schedule.id);
    expect(data).toHaveLength(1);
    expect(data[0]?.status).toBe('succeeded');
    expect(data[0]?.paymentId).toBeTruthy();

    const [payment] = await db.db
      .select()
      .from(payments)
      .where(eq(payments.id, data[0].paymentId!));
    expect(payment?.kind).toBe('scheduled');
  });

  it('completes a future-dated payment after its single run', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '15.00',
      freq: 'once',
      timezone: 'UTC',
      startAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await dueNow(schedule.id);
    await schedules.runDue();

    const after = await schedules.view(me.id, schedule.id);
    expect(after.status).toBe('completed');
    expect(after.nextRunAt).toBeNull();
  });

  it('stops after the maximum number of occurrences', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '1.00',
      freq: 'daily',
      timezone: 'UTC',
      maxOccurrences: 2,
    });

    // Distinct minutes: the occurrence key is truncated to the minute, so three
    // runs inside one minute are deliberately the *same* occurrence.
    for (let i = 3; i >= 1; i--) {
      await dueNow(schedule.id, new Date(Date.now() - i * 86_400_000));
      await schedules.runDue();
    }

    const after = await schedules.view(me.id, schedule.id);
    expect(after.occurrences).toBe(2);
    expect(after.status).toBe('completed');
  });
});

describe('Exactly-once', () => {
  it('pays once when several executors race the same due schedule', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const before = available(payee.id);

    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '75.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await dueNow(schedule.id);

    // Five executors, one due schedule. The unique index on
    // (schedule_id, occurrence) is what makes this safe — no lock is involved
    // in this test at all.
    const results = await Promise.all([
      schedules.runDue(),
      schedules.runDue(),
      schedules.runDue(),
      schedules.runDue(),
      schedules.runDue(),
    ]);

    expect(results.reduce((n, r) => n + r.executed, 0)).toBe(1);
    expect(available(payee.id) - before).toBe(75_00n);

    const runs = await db.db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, schedule.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('succeeded');
  });

  it('never pays the same occurrence twice, even if it comes due again', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const before = available(payee.id);

    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '30.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    const at = await dueNow(schedule.id);
    await schedules.runDue();

    // Force the very same instant to be due again — the shape of a bug where
    // `next_run_at` fails to advance, or an operator rewinds it.
    await dueNow(schedule.id, at);
    await schedules.runDue();

    expect(available(payee.id) - before).toBe(30_00n);
    const runs = await db.db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, schedule.id));
    expect(runs).toHaveLength(1);
  });

  it('derives the payment idempotency key from the occurrence', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '12.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    const at = await dueNow(schedule.id);
    await schedules.runDue();

    const [payment] = await db.db
      .select()
      .from(payments)
      .where(and(eq(payments.fromUserId, me.id), eq(payments.toUserId, payee.id)));
    // Two independent guards agree: the run table cannot hold the occurrence
    // twice, and the ledger cannot post this key twice either.
    expect(payment?.idempotencyKey).toBe(`schedule:${schedule.id}:${occurrenceKey(at)}`);
  });
});

describe('Retry and backoff', () => {
  it('retries a failed run rather than losing it', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user(0n);
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '20.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await dueNow(schedule.id);

    money.ledger.failNext.count = 1;
    await schedules.runDue();

    const [run] = await db.db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, schedule.id));
    expect(run?.status).toBe('pending');
    expect(run?.attempts).toBe(1);
    // Scheduled, not abandoned.
    expect(run?.nextAttemptAt).toBeTruthy();
    expect(run?.failureReason).toBeTruthy();
  });

  it('succeeds on a retry once the cause clears', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const before = available(payee.id);
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '40.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await dueNow(schedule.id);

    money.ledger.failNext.count = 1;
    await schedules.runDue();
    expect(available(payee.id)).toBe(before);

    // Backoff elapsed.
    await elapseBackoff(schedule.id);

    const result = await schedules.runDue();
    expect(result.retried).toBe(1);
    expect(available(payee.id) - before).toBe(40_00n);
  });

  it('backs off further with each attempt', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '5.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await dueNow(schedule.id);

    money.ledger.failNext.count = 1;
    await schedules.runDue();
    const [first] = await db.db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, schedule.id));
    const firstDelay = first.nextAttemptAt!.getTime() - Date.now();

    await db.db
      .update(scheduledRuns)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(scheduledRuns.id, first.id));
    money.ledger.failNext.count = 1;
    await schedules.runDue();

    const [second] = await db.db.select().from(scheduledRuns).where(eq(scheduledRuns.id, first.id));
    const secondDelay = second.nextAttemptAt!.getTime() - Date.now();
    expect(second?.attempts).toBe(2);
    // Doubling, so a persistent failure stops hammering a service that is
    // already struggling.
    expect(secondDelay).toBeGreaterThan(firstDelay * 1.5);
  });

  it('gives up after the attempt limit and marks the run failed', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '5.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await dueNow(schedule.id);

    // Backoff is elapsed *before* each attempt, never after the last one — an
    // update after the final attempt would put a time back on a run the code
    // had correctly cleared, and the assertion would be testing the test.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await elapseBackoff(schedule.id);
      money.ledger.failNext.count = 1;
      await schedules.runDue();
    }

    const [run] = await db.db
      .select()
      .from(scheduledRuns)
      .where(eq(scheduledRuns.scheduleId, schedule.id));
    expect(run?.status).toBe('failed');
    expect(run?.attempts).toBe(3);
    expect(run?.nextAttemptAt).toBeNull();
  });

  it('pauses a schedule that keeps failing, and says so', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '5.00',
      freq: 'daily',
      timezone: 'UTC',
    });

    // Two occurrences, each exhausting its attempts.
    for (let occurrence = 2; occurrence >= 1; occurrence--) {
      await dueNow(schedule.id, new Date(Date.now() - occurrence * 86_400_000));
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await elapseBackoff(schedule.id);
        money.ledger.failNext.count = 1;
        await schedules.runDue();
      }
    }

    const after = await schedules.view(me.id, schedule.id);
    // A standing order against an account that cannot pay should stop and say
    // so, not retry monthly forever while the user assumes it is handled.
    expect(after.status).toBe('paused');

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.scheduledFailed),
          sql`${outbox.payload}->>'aggregateId' = ${schedule.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === schedule.id,
    );
    expect(mine.length).toBeGreaterThan(0);
    const check = validateEvent(Topics.pay.scheduledFailed, mine[0].payload);
    expect(check.ok, JSON.stringify(check)).toBe(true);
  });
});

describe('Lifecycle', () => {
  it('pauses and resumes without firing the backlog it missed', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const before = available(payee.id);

    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '10.00',
      freq: 'daily',
      timezone: 'UTC',
    });

    await schedules.update(me.id, schedule.id, { status: 'paused' });
    // Due while paused — the executor must ignore it.
    await dueNow(schedule.id, new Date(Date.now() - 30 * 86_400_000));
    expect((await schedules.runDue()).executed).toBe(0);
    expect(available(payee.id)).toBe(before);

    const resumed = await schedules.update(me.id, schedule.id, { status: 'active' });
    expect(resumed.status).toBe('active');
    // A month of back-payments must not fire the moment it resumes.
    expect(new Date(resumed.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('cancels, and a cancelled schedule never runs again', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const before = available(payee.id);
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '10.00',
      freq: 'daily',
      timezone: 'UTC',
    });

    await schedules.cancel(me.id, schedule.id);
    await db.db
      .update(scheduledPayments)
      .set({ nextRunAt: new Date(Date.now() - 1000) })
      .where(eq(scheduledPayments.id, schedule.id));

    expect((await schedules.runDue()).executed).toBe(0);
    expect(available(payee.id)).toBe(before);
    expect((await schedules.view(me.id, schedule.id)).status).toBe('cancelled');
  });

  it('refuses to change a cancelled schedule', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '10.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    await schedules.cancel(me.id, schedule.id);
    await expect(schedules.update(me.id, schedule.id, { status: 'active' })).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it('hides a schedule from everyone but its owner', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const stranger = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '10.00',
      freq: 'daily',
      timezone: 'UTC',
    });

    await expect(schedules.view(stranger.id, schedule.id)).rejects.toThrow(/not found/i);
    await expect(schedules.runs(stranger.id, schedule.id)).rejects.toThrow(/not found/i);
    await expect(schedules.cancel(stranger.id, schedule.id)).rejects.toThrow(/not found/i);
  });

  it('pages the list', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    for (let i = 0; i < 3; i++) {
      await schedules.create(ctx(me.id), {
        to: payee.handle,
        asset: 'USD',
        amount: `${i + 1}.00`,
        freq: 'daily',
        timezone: 'UTC',
      });
    }

    const first = await schedules.list(me.id, 2);
    expect(first.data).toHaveLength(2);
    expect(first.meta.hasMore).toBe(true);
    const second = await schedules.list(me.id, 2, first.meta.nextCursor!);
    expect(second.data.filter((s) => first.data.some((f) => f.id === s.id))).toHaveLength(0);
  });
});

describe('Events', () => {
  it('emits a contract-valid pay.scheduled.executed with the occurrence key', async () => {
    const { schedules } = services();
    const me = user();
    const payee = user();
    const schedule = await schedules.create(ctx(me.id), {
      to: payee.handle,
      asset: 'USD',
      amount: '18.00',
      freq: 'daily',
      timezone: 'UTC',
    });
    const at = await dueNow(schedule.id);
    await schedules.runDue();

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.pay.scheduledExecuted),
          sql`${outbox.payload}->>'aggregateId' = ${schedule.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { aggregateId?: string }).aggregateId === schedule.id,
    );
    expect(mine).toHaveLength(1);

    const envelope = eventEnvelopeSchema.parse(mine[0].payload);
    const check = validateEvent(Topics.pay.scheduledExecuted, mine[0].payload);
    expect(check.ok, JSON.stringify(check)).toBe(true);

    const payload = envelope.payload as { occurrence: string; nextRunAt: string | null };
    // The contract calls this "the same value must never execute twice".
    expect(payload.occurrence).toBe(occurrenceKey(at));
    expect(payload.nextRunAt).toBeTruthy();
  });
});
