import { afterEach, describe, expect, it, vi } from 'vitest';
import { PayoutsJobs } from '../payouts/payouts.jobs.js';
import { RemittanceJobs } from '../remittance/remittance.jobs.js';
import { VouchersJobs } from '../vouchers/vouchers.jobs.js';
import { AutopayJobs } from '../autopay/autopay.jobs.js';
import { ReceiptJobs } from '../receipts/receipts.jobs.js';
import { SchedulerJobs } from '../schedules/scheduler.jobs.js';
import { SavingsJobs } from '../savings/savings.jobs.js';
import type { PaymentsDb } from '../db/db.module.js';

/**
 * The seven background jobs, tested for the four promises they all make.
 *
 * Every one of them was at 0% coverage before P4.6's audit, and they are not
 * incidental code: between them they execute standing orders, pay bills, expire
 * vouchers, generate receipts and drive the remittance corridor. They move
 * money with nobody watching, which is precisely why nothing was watching them.
 *
 * Four properties, and each is a real failure that has happened somewhere:
 *
 * 1. **A tick that throws must not kill the interval.** An unhandled rejection
 *    inside `setInterval` takes the timer down with it and the work silently
 *    stops forever, with the process still healthy and still serving traffic.
 * 2. **No leader lock means no work.** Two instances doing the same futile pass
 *    is waste; the lock is the optimisation. Correctness comes from idempotency
 *    keys, but a job that ignores a *failed* lock acquisition is doing neither.
 * 3. **The lock is always released.** Including when the work throws. A held
 *    advisory lock outlives the tick and starves every other instance.
 * 4. **A tick already running is not re-entered.** The timers are short and the
 *    work is not; overlapping passes would double the load and race each other.
 *
 * These are asserted against the real classes rather than a shared base, since
 * there is no shared base — each was written separately, which is exactly how
 * four of them could drift from the fifth without anyone noticing.
 */

type Job = {
  onModuleInit(): void;
  onModuleDestroy(): void;
  /** Private on the classes; reached here so a tick can be driven directly. */
  tick(): Promise<void>;
};

/**
 * A database stub whose advisory-lock answer and work outcome are scripted.
 *
 * ## Why it has a `client.reserve()` (P5.10)
 *
 * The jobs used to take and release their leader lock with two separate
 * `db.execute` calls through the pool, and this stub scripted those. Two pool
 * calls need not share a connection, and session advisory locks belong to one:
 * the unlock could land elsewhere, fail silently, and leave the lock held by an
 * idle connection so every later tick skipped. On the live stack that made
 * workers run intermittently — a card event relayed 93 seconds late.
 *
 * The jobs now go through `AdvisoryLock`, which reserves one connection, locks
 * and unlocks on it, and returns it. So the stub records three things: the lock
 * taken, the lock released (`release`), and the connection given back
 * (`returned`) — and the spec can now assert the property that actually broke,
 * that the unlock happens on the connection that took the lock.
 */
function fakeDb(opts: { locked?: boolean } = {}) {
  const locked = opts.locked ?? true;
  const executed: string[] = [];
  let reserved = 0;
  let returned = 0;
  const execute = vi.fn(async () => {
    executed.push('other');
    return [] as unknown;
  });

  const reserve = vi.fn(async () => {
    const id = ++reserved;
    const conn = Object.assign(
      async (strings: TemplateStringsArray) => {
        const text = strings.join('');
        if (text.includes('pg_try_advisory_lock')) {
          executed.push('acquire');
          return [{ locked }];
        }
        if (text.includes('pg_advisory_unlock')) {
          executed.push(`release@${id}`);
          executed.push('release');
          return [];
        }
        return [];
      },
      {
        release: () => {
          returned++;
          executed.push(`returned@${id}`);
        },
      },
    );
    return conn;
  });

  return {
    handle: { db: { execute }, client: { reserve } } as unknown as PaymentsDb,
    executed,
    /** Connections reserved and not yet given back. Must be zero after a tick. */
    outstanding: () => reserved - returned,
  };
}

/**
 * Each job, with the one service call its tick makes.
 *
 * Constructed lazily so a constructor change fails loudly here instead of
 * silently skipping a job.
 */
function jobs(db: PaymentsDb, work: () => Promise<unknown>) {
  const remit = { advanceDue: vi.fn(work) };
  const vouchers = { expireDue: vi.fn(work) };
  const autopay = { runDue: vi.fn(work), sendDueReminders: vi.fn(work) };
  // `refreshBacklog` keeps the pending-receipt gauge honest and is called after
  // the work. Stubbed rather than omitted: without it the receipts tick threw
  // half way and the lock assertions above still passed, which is the sort of
  // half-green this file exists to stop.
  const receipts = { generateDue: vi.fn(work), refreshBacklog: vi.fn(async () => undefined) };
  const scheduler = { runDue: vi.fn(work) };
  const payouts = { runDue: vi.fn(work) };
  // Two calls per tick, and `runAccrual` is the one spied on. `runAutoSave` is
  // stubbed to succeed rather than sharing `work`, so a scripted rejection
  // reaches the tick from exactly one place — with both wired to `work` the
  // "releases the lock even when the work throws" case could pass on the
  // second call while the first was never reached.
  const savings = {
    runAccrual: vi.fn(work),
    runAutoSave: vi.fn(async () => ({ saved: 0, skipped: 0 })),
  };

  return [
    { name: 'payouts', job: new PayoutsJobs(db, payouts as never) as unknown as Job, spy: payouts.runDue },
    { name: 'remittance', job: new RemittanceJobs(db, remit as never) as unknown as Job, spy: remit.advanceDue },
    { name: 'vouchers', job: new VouchersJobs(db, vouchers as never) as unknown as Job, spy: vouchers.expireDue },
    { name: 'autopay', job: new AutopayJobs(db, autopay as never) as unknown as Job, spy: autopay.runDue },
    { name: 'receipts', job: new ReceiptJobs(db, receipts as never) as unknown as Job, spy: receipts.generateDue },
    { name: 'scheduler', job: new SchedulerJobs(db, scheduler as never) as unknown as Job, spy: scheduler.runDue },
    { name: 'savings', job: new SavingsJobs(db, savings as never) as unknown as Job, spy: savings.runAccrual },
  ];
}

/**
 * Names the jobs, without constructing them — for `it.each` titles.
 *
 * Each case builds its own instances, so one test's stub cannot leak into
 * another's.
 */
const NAMES = [
  'remittance',
  'vouchers',
  'autopay',
  'receipts',
  'scheduler',
  'payouts',
  'savings',
] as const;

function only(name: string, db: PaymentsDb, work: () => Promise<unknown>) {
  return jobs(db, work).find((j) => j.name === name)!;
}

afterEach(() => vi.restoreAllMocks());

describe('a failing tick never kills the timer', () => {
  it.each(NAMES)('%s survives a throwing tick', async (name) => {
    // Driven directly rather than through `onModuleInit`, because only two of
    // the five tick at boot (see the last block) and a test that waited for one
    // would silently pass by doing nothing for the other three.
    const db = fakeDb();
    const { job } = only(name, db.handle, async () => Promise.reject(new Error('on fire')));
    // No rejection escapes: an unhandled one inside `setInterval` takes the
    // timer with it, and the job then looks alive while doing nothing.
    await expect(job.tick()).resolves.toBeUndefined();
  });
});

describe('the leader lock', () => {
  it.each(NAMES)('%s asks for the lock before doing any work', async (name) => {
    const db = fakeDb();
    const { job, spy } = only(name, db.handle, async () => ({ done: 1 }));
    await job.tick();
    expect(db.executed[0], `${name} worked before asking`).toBe('acquire');
    expect(spy).toHaveBeenCalled();
  });

  it.each(NAMES)('%s does nothing when another instance holds the lock', async (name) => {
    const db = fakeDb({ locked: false });
    const { job, spy } = only(name, db.handle, async () => ({ done: 1 }));
    await job.tick();
    expect(spy, `${name} worked without the lock`).not.toHaveBeenCalled();
    // And it does not release a lock it never took. `pg_advisory_unlock` on an
    // unheld lock warns in Postgres, and on a session-shared key would release
    // somebody else's.
    expect(db.executed, `${name} released a lock it never held`).not.toContain('release');
  });

  it.each(NAMES)('%s releases the lock even when the work throws', async (name) => {
    // The one that bites hardest. A held advisory lock outlives the tick, so a
    // single bad pass starves every instance until the connection is recycled.
    const db = fakeDb();
    const { job } = only(name, db.handle, async () => Promise.reject(new Error('boom')));
    await job.tick();
    expect(db.executed, `${name} kept the lock after a failure`).toContain('release');
  });

  /*
   * The property that actually broke (P5.10). Two pool calls need not share a
   * connection; a session lock released from the wrong one stays held by an
   * idle connection, and every later tick skips. Asserted here as: the unlock is
   * issued on the very connection that took the lock, and that connection goes
   * back to the pool afterwards — in both the success and the failure path.
   */
  it.each(NAMES)('%s unlocks on the connection that took the lock, and returns it', async (name) => {
    for (const outcome of ['ok', 'throws'] as const) {
      const db = fakeDb();
      const work =
        outcome === 'ok' ? async () => ({ done: 1 }) : async () => Promise.reject(new Error('boom'));
      const { job } = only(name, db.handle, work);
      await job.tick();

      const releasedOn = db.executed.find((e) => e.startsWith('release@'));
      const returnedAfter = db.executed.find((e) => e.startsWith('returned@'));
      expect(releasedOn, `${name} (${outcome}) never unlocked`).toBeDefined();
      expect(releasedOn!.split('@')[1], `${name} (${outcome}) unlocked on another connection`).toBe(
        returnedAfter!.split('@')[1],
      );
      expect(db.outstanding(), `${name} (${outcome}) kept a reserved connection`).toBe(0);
    }
  });

  it.each(NAMES)('%s gives the connection back when it loses the race', async (name) => {
    const db = fakeDb({ locked: false });
    const { job } = only(name, db.handle, async () => ({ done: 1 }));
    await job.tick();
    // A failed try must not hold a pool slot — ten losing instances would
    // otherwise exhaust the pool of ten.
    expect(db.outstanding(), `${name} kept a connection after losing`).toBe(0);
  });
});

describe('ticks do not overlap', () => {
  it.each(NAMES)('%s will not re-enter a pass that is still running', async (name) => {
    // Work that never settles: the second tick must find the running flag set
    // and return, not queue behind the first.
    const db = fakeDb();
    const { job, spy } = only(name, db.handle, () => new Promise<never>(() => {}));

    void job.tick(); // deliberately not awaited — it never resolves
    await new Promise((r) => setTimeout(r, 10));
    await job.tick(); // must return immediately

    expect(spy.mock.calls.length, `${name} re-entered a running tick`).toBe(1);
  });
});

describe('which jobs sweep at boot, and why only those', () => {
  /*
   * Two of the five call `tick()` from `onModuleInit`; three do not. That looked
   * like drift when this spec was first written and it is not, so it is pinned
   * rather than "fixed".
   *
   * The question is only ever "how stale can this get after a restart?", and
   * that is the tick interval. Vouchers tick **hourly**, so a deployment that
   * has been down over a weekend would otherwise misreport its own liabilities
   * for an hour — its boot sweep is load-bearing and its comment says so. The
   * others tick between one and thirty seconds, where a boot sweep saves less
   * time than the restart itself took.
   *
   * Remittance boot-ticks too, at a 15-second interval, which buys almost
   * nothing — it is there so a verification script's first `advance` finds work
   * already claimed. Harmless, and recorded here so the next person does not
   * "fix" the other three to match it.
   *
   * Payouts deliberately does **not**, and its reason is different from the
   * other three: a queued batch is money about to leave somebody's account, and
   * starting one within milliseconds of a process coming up — possibly
   * mid-deployment, possibly with several instances racing — is the wrong
   * instinct. Its first tick is two seconds away, which is soon enough.
   *
   * Savings *does*, and it is the exact mirror of the payout argument rather
   * than an inconsistency with it. Its interval is ten minutes — the longest
   * here — and the work credits profit *to* people. A process down over a
   * weekend should catch those days up the moment it returns, and every posting
   * is keyed on its period, so a boot sweep racing the interval costs nothing.
   * Direction of the money is what separates the two calls, not taste.
   */
  it.each([
    ['vouchers', true, 'hourly — a weekend of downtime must not become an hour of wrong books'],
    ['remittance', true, '15s — redundant, but it makes a verification script deterministic'],
    ['autopay', false, '30s'],
    ['receipts', false, '3s'],
    ['scheduler', false, '5s'],
    ['payouts', false, '2s — and a boot sweep would start paying people mid-deployment'],
    [
      'savings',
      true,
      '10min — and it credits money to users rather than moving it out of them',
    ],
    // The third element of each row is the reason, present so the test name
    // explains itself. `it.each` types the callback against the full tuple, so
    // it has to be accepted even though only the first two are used.
  ] as const)('%s boot-sweep = %s (%s)', async (name, expected, _why) => {
    const db = fakeDb();
    const { job, spy } = only(name, db.handle, async () => ({}));
    job.onModuleInit();
    await new Promise((r) => setTimeout(r, 20));
    job.onModuleDestroy();
    expect(spy.mock.calls.length > 0, `${name} boot-sweep`).toBe(expected);
  });
});

describe('timers do not hold the process open', () => {
  it.each(jobs(fakeDb().handle, async () => ({})))('$name unrefs its interval', ({ job }) => {
    // Without `unref`, a job keeps Node alive and every integration run hangs
    // at the end instead of exiting.
    const spy = vi.spyOn(global, 'setInterval');
    job.onModuleInit();
    const timer = spy.mock.results[0]?.value as NodeJS.Timeout | undefined;
    expect(timer).toBeDefined();
    // `unref()` returns the timer; having been called is what matters, and the
    // only observable proof is that the handle is not referenced.
    expect((timer as unknown as { hasRef?: () => boolean }).hasRef?.()).toBe(false);
    job.onModuleDestroy();
    spy.mockRestore();
  });
});
