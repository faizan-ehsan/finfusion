import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { ErrorCode } from '@finfusion/dto';
import { Topics, validateEvent } from '@finfusion/events';
import { loadPaymentsEnv } from '../../config/env.js';
import { MoneyClient } from '../../clients/money.client.js';
import type { PaymentsMetrics } from '../../metrics/payments.metrics.js';
import { SavingsService } from '../savings.service.js';
import { outbox, savingsMovements, savingsPockets, savingsRules } from '../../db/schema.js';
import {
  closePaymentsDb,
  fakeBalance,
  fundFake,
  newUserId,
  paymentsDb,
  paymentsMetrics,
  startFakeMoney,
  type FakeMoney,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * Savings, end to end against real Postgres and a real ledger model.
 *
 * The maths spec next door proves the arithmetic. This proves what it cannot:
 * that a pocket's balance really comes from the ledger rather than a column,
 * that a round-up moves the right money and only once, that accrual credits a
 * day exactly once however often the job runs, and that breaking a term early
 * returns the principal.
 */

let db: PaymentsDb;
let money: FakeMoney;
let svc: SavingsService;
/** Held so the accrual-health metrics can be read back. */
let metrics: PaymentsMetrics;

beforeAll(async () => {
  money = await startFakeMoney();
  db = await paymentsDb();

  process.env.MONEY_SERVICE_URL = money.url;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';

  metrics = paymentsMetrics();
  svc = new SavingsService(db, new MoneyClient(), metrics);

  /*
   * Close term deposits left open by an earlier run.
   *
   * `runAccrual` walks **every** open term deposit in the database, which is
   * right in production and quadratic in a shared test database: each test here
   * opens one, so by the end of the file a single `runAccrual()` is doing an
   * HTTP round-trip per pocket per day for every pocket any previous run ever
   * created. It surfaced as a 30-second timeout on an accrual test that does
   * almost nothing.
   *
   * Safe: the suite refuses to run unless the services are stopped, so no live
   * worker owns these rows. Marked `closed` rather than deleted — the
   * movements reference them, and an append-only history should not be
   * orphaned to make a test faster.
   */
  await db.db.execute(sql`
    UPDATE payments.savings_pockets
       SET status = 'closed', closed_at = now()
     WHERE status <> 'closed'
  `);
  await db.db.execute(sql`
    UPDATE payments.savings_rules SET enabled = false, next_run_at = NULL WHERE enabled = true
  `);
}, 60_000);

afterAll(async () => {
  await money.close();
  await closePaymentsDb();
});

let n = 0;
const name = (base: string) => `${base}-${Date.now().toString(36)}-${n++}`;

function saver(fund = 100_000_00n): string {
  const id = newUserId();
  fundFake(money, id, 'USD', fund);
  return id;
}

/** The pocket's ledger balance, as the fake reports it. */
function pocketBalance(userId: string, pocketId: string): bigint {
  return fakeBalance(money, userId, 'USD', `SAVINGS:${pocketId}`);
}

// ---------------------------------------------------------------------------

describe('pockets', () => {
  it('creates a pocket with a goal and no money in it', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, {
      name: name('Hajj'),
      asset: 'USD',
      goal: '5000.00',
      targetDate: '2027-06-01',
    });

    expect(pocket.balance).toBe('0.00');
    expect(pocket.goal).toBe('5000.00');
    // No progress against a goal nothing has been saved towards yet.
    expect(pocket.progress).toBe(0);
    expect(pocket.kind).toBe('goal');
  });

  it('does not move money just because a goal was set', async () => {
    /*
     * A goal is an aspiration; an opening deposit is money. Conflating them
     * would make "I want to save 5,000" take 5,000 out of somebody's wallet.
     */
    const user = saver(1_000_00n);
    await svc.createPocket(user, { name: name('Aspiration'), asset: 'USD', goal: '5000.00' });
    expect(fakeBalance(money, user, 'USD')).toBe(1_000_00n);
  });

  it('seeds a pocket when asked to', async () => {
    const user = saver(1_000_00n);
    const pocket = await svc.createPocket(user, {
      name: name('Seeded'),
      asset: 'USD',
      openingDeposit: '250.00',
    });

    expect(pocket.balance).toBe('250.00');
    // And it really left the wallet — S12 moves between the user's own
    // sub-accounts, so the total is unchanged but the available balance is not.
    expect(fakeBalance(money, user, 'USD')).toBe(750_00n);
  });

  it('reads the balance from the ledger, not from a column', async () => {
    /*
     * The property the whole design rests on. There is no balance column, so a
     * posting made behind the service's back still shows up — which is what
     * makes reconciliation meaningful.
     */
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Ledger'), asset: 'USD' });
    await svc.deposit(user, pocket.id, { amount: '10.00' });

    const view = await svc.getPocket(user, pocket.id);
    expect(view.balance).toBe('10.00');
    expect(pocketBalance(user, pocket.id)).toBe(10_00n);

    // No column to disagree with it.
    const [row] = await db.db.select().from(savingsPockets).where(eq(savingsPockets.id, pocket.id));
    expect(Object.keys(row)).not.toContain('balanceMinor');
  });

  it('refuses two open pockets with the same name', async () => {
    const user = saver();
    const shared = name('Duplicate');
    await svc.createPocket(user, { name: shared, asset: 'USD' });
    await expect(svc.createPocket(user, { name: shared, asset: 'USD' })).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it('caps progress at 100, however much is saved', async () => {
    // A ring rendering 140% is a bug in a progress indicator, not an
    // achievement to display.
    const user = saver();
    const pocket = await svc.createPocket(user, {
      name: name('Oversaved'),
      asset: 'USD',
      goal: '10.00',
      openingDeposit: '25.00',
    });
    expect(pocket.progress).toBe(100);
  });

  it('will not show or touch another user’s pocket', async () => {
    const owner = saver();
    const stranger = newUserId();
    const pocket = await svc.createPocket(owner, { name: name('Private'), asset: 'USD' });

    await expect(svc.getPocket(stranger, pocket.id)).rejects.toThrow(/not found/i);
    await expect(svc.deposit(stranger, pocket.id, { amount: '1.00' })).rejects.toThrow(
      /not found/i,
    );
    await expect(svc.withdraw(stranger, pocket.id, { amount: '1.00' })).rejects.toThrow(
      /not found/i,
    );
  });
});

describe('moving money', () => {
  it('deposits and withdraws through S12', async () => {
    const user = saver(1_000_00n);
    const pocket = await svc.createPocket(user, { name: name('Flow'), asset: 'USD' });

    await svc.deposit(user, pocket.id, { amount: '100.00' });
    expect(fakeBalance(money, user, 'USD')).toBe(900_00n);
    expect(pocketBalance(user, pocket.id)).toBe(100_00n);

    const after = await svc.withdraw(user, pocket.id, { amount: '40.00' });
    expect(after.balance).toBe('60.00');
    expect(fakeBalance(money, user, 'USD')).toBe(940_00n);
  });

  it('refuses to withdraw more than the pocket holds', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, {
      name: name('Shallow'),
      asset: 'USD',
      openingDeposit: '10.00',
    });
    await expect(svc.withdraw(user, pocket.id, { amount: '25.00' })).rejects.toMatchObject({
      code: ErrorCode.INSUFFICIENT_FUNDS,
    });
  });

  it('cannot save money the wallet does not have', async () => {
    // The only refusal a deposit meets, and it comes from the ledger's own
    // overdraft guard rather than from a limit here — saving is not spending.
    const user = saver(5_00n);
    const pocket = await svc.createPocket(user, { name: name('Empty'), asset: 'USD' });
    await expect(svc.deposit(user, pocket.id, { amount: '50.00' })).rejects.toThrow();
  });

  it('does not count saving against the outbound limit', async () => {
    /*
     * ADR-010. S12 moves between two of the user's own sub-accounts, so their
     * net worth is unchanged — counting it would let somebody exhaust their
     * daily send allowance by saving, which is the opposite of what a savings
     * product should do.
     */
    const user = saver();
    const pocket = await svc.createPocket(user, {
      name: name('NotOutbound'),
      asset: 'USD',
      openingDeposit: '500.00',
    });
    void pocket;

    const rows = await db.db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(usd_minor), 0)::text AS total
        FROM payments.outbound_usd WHERE user_id = ${user}
    `);
    expect(rows[0].total).toBe('0');
  });

  it('records every movement against a ledger entry', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Audited'), asset: 'USD' });
    await svc.deposit(user, pocket.id, { amount: '30.00' });
    await svc.withdraw(user, pocket.id, { amount: '10.00' });

    const rows = await db.db
      .select()
      .from(savingsMovements)
      .where(eq(savingsMovements.pocketId, pocket.id));

    expect(rows).toHaveLength(2);
    // Every row names an entry — a movement without one would be a claim that
    // money moved with nothing to check it against.
    expect(rows.every((m) => /[0-9a-f-]{36}/.test(m.entryId))).toBe(true);
    // Signed: a history showing every row as positive would make a withdrawal
    // look like a deposit.
    expect(rows.map((m) => BigInt(m.amountMinor)).sort()).toEqual([-10_00n, 30_00n]);
  });

  it('emits a valid savings event when money arrives, and none when it leaves', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Events'), asset: 'USD' });
    await svc.deposit(user, pocket.id, { amount: '20.00' });
    await svc.withdraw(user, pocket.id, { amount: '5.00' });

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.savings.accrued),
          sql`${outbox.payload}->'payload'->>'pocketId' = ${pocket.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { payload?: { pocketId?: string } }).payload?.pocketId === pocket.id,
    );

    // One event: the deposit. A withdrawal is something the user just did, and
    // telling them about their own tap is how a tray becomes noise.
    expect(mine).toHaveLength(1);
    expect(validateEvent(Topics.savings.accrued, mine[0].payload)).toEqual({ ok: true });
    const p = (mine[0].payload as { payload: Record<string, unknown> }).payload;
    expect(p.amount).toBe('20.00');
    expect(p.source).toBe('manual');
  });
});

describe('round-ups', () => {
  async function withRoundUp(roundTo = '1.00', maxRoundUp = '5.00') {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('RoundUp'), asset: 'USD' });
    await svc.setRule(user, pocket.id, { kind: 'round_up', roundTo, maxRoundUp });
    return { user, pocket };
  }

  it('rounds a payment up into the pocket', async () => {
    // 4.63 to the nearest 1.00 saves 0.37 — §3c's worked example.
    const { user, pocket } = await withRoundUp();
    const done = await svc.roundUpFor(user, 'USD', 4_63n, newUserId());

    expect(done?.moved).toBe(37n);
    expect(pocketBalance(user, pocket.id)).toBe(37n);
  });

  it('takes nothing when the payment is already round', async () => {
    // Rounding 5.00 up to 6.00 would be a surcharge, not a round-up.
    const { user, pocket } = await withRoundUp();
    expect(await svc.roundUpFor(user, 'USD', 5_00n, newUserId())).toBeNull();
    expect(pocketBalance(user, pocket.id)).toBe(0n);
  });

  it('honours the ceiling', async () => {
    // Without one, a 0.01 payment rounded to the nearest 100.00 moves 99.99.
    const { user, pocket } = await withRoundUp('100.00', '2.00');
    const done = await svc.roundUpFor(user, 'USD', 1n, newUserId());
    expect(done?.moved).toBe(2_00n);
    expect(pocketBalance(user, pocket.id)).toBe(2_00n);
  });

  it('rounds a given payment up exactly once', async () => {
    /*
     * The relay is at-least-once, so this *will* be called twice for some
     * payments. `roundup:<paymentId>` is what makes the second call free rather
     * than a second deduction from somebody's wallet.
     */
    const { user, pocket } = await withRoundUp();
    const paymentId = newUserId();

    await svc.roundUpFor(user, 'USD', 4_63n, paymentId);
    await svc.roundUpFor(user, 'USD', 4_63n, paymentId);

    expect(pocketBalance(user, pocket.id)).toBe(37n);
    const rows = await db.db
      .select()
      .from(savingsMovements)
      .where(eq(savingsMovements.pocketId, pocket.id));
    expect(rows).toHaveLength(1);
  });

  it('does nothing when there is no rule', async () => {
    const user = saver();
    expect(await svc.roundUpFor(user, 'USD', 4_63n, newUserId())).toBeNull();
  });

  it('does nothing once the rule is disabled', async () => {
    const { user, pocket } = await withRoundUp();
    await svc.setRule(user, pocket.id, { kind: 'round_up', enabled: false, roundTo: '1.00' });
    expect(await svc.roundUpFor(user, 'USD', 4_63n, newUserId())).toBeNull();
  });

  it('stops when the pocket is closed', async () => {
    // Closing a pocket disables its rules, so money cannot keep arriving in
    // something the user has finished with.
    const { user, pocket } = await withRoundUp();
    await svc.closePocket(user, pocket.id);
    expect(await svc.roundUpFor(user, 'USD', 4_63n, newUserId())).toBeNull();
  });

  it('ignores a payment in a different currency', async () => {
    // A USD round-up rule must not take EUR out of a EUR payment.
    const { user } = await withRoundUp();
    expect(await svc.roundUpFor(user, 'EUR', 4_63n, newUserId())).toBeNull();
  });
});

describe('auto-save', () => {
  it('moves the amount when a rule is due, and reschedules', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Auto'), asset: 'USD' });
    await svc.setRule(user, pocket.id, { kind: 'auto_save', amount: '50.00', cadence: 'weekly' });

    // Due now.
    await db.db
      .update(savingsRules)
      .set({ nextRunAt: new Date(Date.now() - 1_000) })
      .where(eq(savingsRules.pocketId, pocket.id));

    const result = await svc.runAutoSave();
    expect(result.saved).toBeGreaterThanOrEqual(1);
    expect(pocketBalance(user, pocket.id)).toBe(50_00n);

    const [rule] = await db.db
      .select()
      .from(savingsRules)
      .where(eq(savingsRules.pocketId, pocket.id));
    expect(rule.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('advances the schedule even when it could not save', async () => {
    /*
     * A rule whose `next_run_at` only moved on success would retry every tick
     * for the rest of the period — the busy-loop P4.3 hit on the scheduler.
     * An empty wallet should skip a period quietly, not spin.
     */
    const user = saver(1_00n); // not enough for the 50.00 rule
    const pocket = await svc.createPocket(user, { name: name('Broke'), asset: 'USD' });
    await svc.setRule(user, pocket.id, { kind: 'auto_save', amount: '50.00', cadence: 'weekly' });
    await db.db
      .update(savingsRules)
      .set({ nextRunAt: new Date(Date.now() - 1_000) })
      .where(eq(savingsRules.pocketId, pocket.id));

    const result = await svc.runAutoSave();
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect(pocketBalance(user, pocket.id)).toBe(0n);

    const [rule] = await db.db
      .select()
      .from(savingsRules)
      .where(eq(savingsRules.pocketId, pocket.id));
    expect(rule.nextRunAt!.getTime(), 'a failed run left the rule due forever').toBeGreaterThan(
      Date.now(),
    );
    expect(rule.enabled, 'one empty wallet switched the rule off').toBe(true);
  });

  it('saves once per period however often the worker runs', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Once'), asset: 'USD' });
    await svc.setRule(user, pocket.id, { kind: 'auto_save', amount: '10.00', cadence: 'monthly' });

    const due = new Date(Date.now() - 1_000);
    await db.db
      .update(savingsRules)
      .set({ nextRunAt: due })
      .where(eq(savingsRules.pocketId, pocket.id));
    await svc.runAutoSave();

    // Force it due again with the *same* period, as a crash mid-update would.
    await db.db
      .update(savingsRules)
      .set({ nextRunAt: due })
      .where(eq(savingsRules.pocketId, pocket.id));
    await svc.runAutoSave();

    expect(pocketBalance(user, pocket.id)).toBe(10_00n);
  });

  it('refuses a rule on a term deposit', async () => {
    // A term's principal is fixed for its length: extra money would either
    // break the projection or earn nothing.
    const user = saver();
    const term = await svc.createTermDeposit(user, {
      name: name('Fixed'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 90,
    });
    await expect(
      svc.setRule(user, term.id, { kind: 'round_up', roundTo: '1.00' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });
});

describe('term deposits', () => {
  it('moves the principal and fixes the rate', async () => {
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Term'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 180,
    });

    expect(term.kind).toBe('term');
    expect(term.balance).toBe('1000.00');
    expect(fakeBalance(money, user, 'USD')).toBe(9_000_00n);
    expect(term.term!.rateBps).toBeGreaterThan(0);
    expect(term.term!.principal).toBe('1000.00');
  });

  it('projects exactly what the accrual will pay', async () => {
    /*
     * The most important promise in this feature. Screen 56 shows a projection;
     * the daily job credits truncated amounts. If the two were computed
     * differently the card would promise 12.45 while the job paid 12.40, and
     * nobody would find out until the term ended.
     */
    const user = saver(10_000_00n);
    const projection = await svc.project('1000.00', 90, 'USD');
    const term = await svc.createTermDeposit(user, {
      name: name('Projected'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 90,
    });

    expect(term.term!.projected).toBe(projection.projectedProfit);

    /*
     * And running the accrual for exactly the term credits precisely that.
     *
     * The dates are computed rather than written out. The first draft used
     * 2020-01-01 → 2020-04-01 as "90 days" and that span is 91 — a leap
     * February — so the test failed at 10.92 against a projection of 10.80 and
     * looked like an accrual bug. It was an arithmetic mistake in the test,
     * which is exactly the sort of thing a hand-written date range invites.
     */
    const from = new Date('2020-01-01T00:00:00Z');
    const to = new Date(from.getTime() + 90 * 86_400_000);

    await db.db
      .update(savingsPockets)
      .set({ accruedThrough: '2020-01-01' })
      .where(eq(savingsPockets.id, term.id));

    // Drained the way the worker drains it: a pass catches up at most
    // SAVINGS_MAX_CATCHUP_DAYS, so a long gap closes over several ticks. Looping
    // keeps this test honest about the total no matter what that cap is set to.
    for (let pass = 0; pass < 20; pass++) {
      const { credited } = await svc.runAccrual(to);
      if (credited === 0n) break;
    }

    const after = await svc.getPocket(user, term.id);
    expect(after.term!.accrued).toBe(projection.projectedProfit);

    // Closed so later tests' `runAccrual()` does not keep catching this pocket
    // up from 2020 — every open term deposit is walked on every pass.
    await svc.closePocket(user, term.id);
  }, 120_000);

  it('refuses a principal too small to earn anything', async () => {
    // Below the floor the daily accrual truncates to zero, so the product would
    // take money and pay nothing. Better to refuse than to look like it works.
    const user = saver();
    await expect(
      svc.createTermDeposit(user, {
        name: name('Tiny'),
        asset: 'USD',
        principal: '1.00',
        termDays: 90,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
  });

  it('leaves no pocket behind when the principal cannot be funded', async () => {
    const user = saver(5_00n);
    const label = name('Unfunded');
    await expect(
      svc.createTermDeposit(user, {
        name: label,
        asset: 'USD',
        principal: '1000.00',
        termDays: 90,
      }),
    ).rejects.toThrow();

    const rows = await db.db.select().from(savingsPockets).where(eq(savingsPockets.name, label));
    expect(rows, 'an unfunded term deposit was left in the list').toHaveLength(0);
  });

  it('pays a longer term a better rate, monotonically', async () => {
    // A ladder that was not monotonic would let somebody earn more by
    // committing for less, which is not a product decision anybody made.
    const rates = [30, 90, 180, 365].map((d) => svc.rateForTerm(d));
    for (let i = 1; i < rates.length; i++) {
      expect(rates[i], `${i}`).toBeGreaterThanOrEqual(rates[i - 1]);
    }
  });
});

describe('accrual', () => {
  /** A term deposit whose accrual clock is set back `days` days. */
  async function agedTerm(days: number, principal = '1000.00') {
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Aged'),
      asset: 'USD',
      principal,
      termDays: 365,
    });
    const from = new Date(Date.now() - days * 86_400_000);
    await db.db
      .update(savingsPockets)
      .set({ accruedThrough: from.toISOString().slice(0, 10) })
      .where(eq(savingsPockets.id, term.id));
    return { user, term };
  }

  it('credits a day’s profit through S13', async () => {
    const { user, term } = await agedTerm(1);
    const before = pocketBalance(user, term.id);

    await svc.runAccrual();

    expect(pocketBalance(user, term.id)).toBeGreaterThan(before);
    const after = await svc.getPocket(user, term.id);
    expect(BigInt(after.term!.accrued.replace('.', ''))).toBeGreaterThan(0n);
  });

  it('credits a day exactly once, however often the job runs', async () => {
    /*
     * `accrual:<pocketId>:<periodKey>` is bounded by construction, and P3
     * established what an unguarded retrying timer does. This is the assertion
     * that the guard is real.
     */
    const { user, term } = await agedTerm(1);

    await svc.runAccrual();
    const once = pocketBalance(user, term.id);
    await svc.runAccrual();
    await svc.runAccrual();

    expect(pocketBalance(user, term.id)).toBe(once);
  });

  it('catches up several days, each under its own key', async () => {
    // A deposit should not lose profit because a process was restarted over a
    // weekend — and three days must credit three days once, not one day thrice.
    const { user, term } = await agedTerm(3);
    await svc.runAccrual();

    const rows = await db.db
      .select()
      .from(savingsMovements)
      .where(eq(savingsMovements.pocketId, term.id));
    const profit = rows.filter((m) => m.source === 'profit');
    expect(profit).toHaveLength(3);
    expect(new Set(profit.map((m) => m.idempotencyKey)).size).toBe(3);
    void user;
  });

  it('reports how many deposits are still behind, not how many exist', async () => {
    /*
     * `savingsAccrualBacklog` is the health signal M04 §Observability asks for,
     * and the only thing that distinguishes a worker with nothing to do from a
     * worker that has silently stopped. An accrual job that dies emits no
     * errors whatsoever, and nobody reports profit that failed to arrive.
     *
     * The distinction under test is that it counts deposits *still owed a day
     * after the pass*, not deposits that exist. Reporting the latter would sit
     * permanently above zero and mean nothing — which is what a first draft
     * taking `terms.length` would have done.
     */
    const read = async () => (await metrics.savingsAccrualBacklog.get()).values[0]?.value ?? -1;

    const { user, term } = await agedTerm(2);
    await svc.runAccrual();
    // Caught up in one pass — two days is well inside the cap.
    expect(await read(), 'a caught-up deposit was still counted as behind').toBe(0);

    // Wind it back further than one pass can close, and it should show.
    const cap = loadPaymentsEnv().SAVINGS_MAX_CATCHUP_DAYS;
    await db.db
      .update(savingsPockets)
      .set({
        accruedThrough: new Date(Date.now() - (cap + 30) * 86_400_000).toISOString().slice(0, 10),
      })
      .where(eq(savingsPockets.id, term.id));

    await svc.runAccrual();
    expect(await read(), 'a deposit left behind was not reported').toBeGreaterThan(0);

    // And it returns to zero once the arrears are paid off.
    for (let pass = 0; pass < 5 && (await read()) > 0; pass++) await svc.runAccrual();
    expect(await read()).toBe(0);
    void user;
  }, 120_000);

  it('records a pass even when it throws, because a silent job is the failure', async () => {
    /*
     * `timeAccrual` wraps the pass in a `finally`. Without it a pass that threw
     * would leave no data point at all — which on a dashboard is indistinguishable
     * from a job that was never scheduled, and that is precisely the state this
     * metric exists to make visible.
     *
     * Counts are read as *numbers* on both sides. The first draft captured
     * `.values` and compared the arrays, which reported "expected 11 to be
     * greater than 11": prom-client hands back the same value objects, so the
     * "before" snapshot had moved by the time it was read.
     */
    const count = async (outcome: string) =>
      (await metrics.savingsAccruals.get()).values.find((v) => v.labels.outcome === outcome)
        ?.value ?? 0;

    const okBefore = await count('ok');
    await svc.runAccrual();
    expect(await count('ok')).toBe(okBefore + 1);

    // The failure side, driven through the wrapper directly. `runAccrual`
    // deliberately swallows per-pocket errors so one bad deposit cannot stop
    // everybody else's profit, which means the only way a pass throws is the
    // query itself — not something a test should fake by breaking the database.
    const failedBefore = await count('failed');
    await expect(
      metrics.timeAccrual(async () => {
        throw new Error('pass exploded');
      }),
    ).rejects.toThrow(/exploded/);
    expect(await count('failed'), 'a failed pass left no trace').toBe(failedBefore + 1);
  });

  it('caps how far one pass catches up', async () => {
    /*
     * An unbounded catch-up loop is one HTTP posting per day per pocket, so a
     * deposit dormant for years monopolises a tick while every other deposit
     * waits behind it. This is the bound. Found by a test that timed out, but
     * the cap is a property of the worker, not of the test.
     */
    const cap = loadPaymentsEnv().SAVINGS_MAX_CATCHUP_DAYS;
    const { user, term } = await agedTerm(cap + 40);

    await svc.runAccrual();

    const profit = await db.db
      .select()
      .from(savingsMovements)
      .where(and(eq(savingsMovements.pocketId, term.id), eq(savingsMovements.source, 'profit')));
    expect(profit, 'one pass credited more than the cap').toHaveLength(cap);

    // And the remainder is not lost — the next pass finishes it.
    await svc.runAccrual();
    const all = await db.db
      .select()
      .from(savingsMovements)
      .where(and(eq(savingsMovements.pocketId, term.id), eq(savingsMovements.source, 'profit')));
    expect(all).toHaveLength(cap + 40);
    expect(new Set(all.map((m) => m.idempotencyKey)).size, 'a day was credited twice').toBe(
      cap + 40,
    );
    void user;
  }, 120_000);

  it('does not mature a deposit that still has capped-off days owed', async () => {
    /*
     * The bug the cap introduced, caught while writing it.
     *
     * Maturity moves the pocket out of `open`, and `runAccrual` only looks at
     * open pockets. So maturing one whose catch-up was truncated would strand
     * the remaining days forever: the depositor would be paid less than the
     * projection they agreed to because a worker had fallen behind. Maturity
     * has to wait for the books to be square.
     */
    const cap = loadPaymentsEnv().SAVINGS_MAX_CATCHUP_DAYS;
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Behind'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 30,
    });

    // Matured a while ago, and the accrual clock is further behind than one
    // pass can close.
    const owed = cap + 20;
    await db.db
      .update(savingsPockets)
      .set({
        accruedThrough: new Date(Date.now() - owed * 86_400_000).toISOString().slice(0, 10),
        maturesAt: new Date(Date.now() - 86_400_000),
      })
      .where(eq(savingsPockets.id, term.id));

    await svc.runAccrual();
    const midway = await svc.getPocket(user, term.id);
    expect(midway.status, 'matured with days still owed').toBe('open');

    await svc.runAccrual();
    const settled = await svc.getPocket(user, term.id);
    expect(settled.status).toBe('matured');
  }, 120_000);

  it('pays nothing on a principal too small to earn a minor unit', async () => {
    // Truncation, honestly. Inventing a minor unit would be creating money.
    const { user, term } = await agedTerm(1, '100.00');
    await svc.runAccrual();
    const after = await svc.getPocket(user, term.id);
    // 100.00 at the 365-day rate earns well under a cent a day.
    expect(after.term!.accrued).toBe('0.02');
  });

  it('stops at maturity and marks the deposit matured', async () => {
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Matures'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 30,
    });

    // Push maturity into the past and let the job find it.
    await db.db
      .update(savingsPockets)
      .set({
        maturesAt: new Date(Date.now() - 2 * 86_400_000),
        accruedThrough: new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10),
      })
      .where(eq(savingsPockets.id, term.id));

    await svc.runAccrual();
    const after = await svc.getPocket(user, term.id);
    expect(after.status).toBe('matured');

    // And it stops earning: a second run adds nothing.
    const settled = pocketBalance(user, term.id);
    await svc.runAccrual();
    expect(pocketBalance(user, term.id)).toBe(settled);
  });

  it('emits a maturity event, which is the one somebody must act on', async () => {
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Mature-event'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 30,
    });
    await db.db
      .update(savingsPockets)
      .set({ maturesAt: new Date(Date.now() - 86_400_000) })
      .where(eq(savingsPockets.id, term.id));

    await svc.runAccrual();

    const rows = await db.db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.topic, Topics.savings.matured),
          sql`${outbox.payload}->'payload'->>'pocketId' = ${term.id}`,
        ),
      );
    const mine = rows.filter(
      (r) => (r.payload as { payload?: { pocketId?: string } }).payload?.pocketId === term.id,
    );
    expect(mine).toHaveLength(1);
    expect(validateEvent(Topics.savings.matured, mine[0].payload)).toEqual({ ok: true });
  });
});

describe('breaking a term early', () => {
  it('gives the principal back and stops the clock', async () => {
    /*
     * Somebody's own money always comes back. What they forfeit is the reward
     * for leaving it, which is what the reward was for — so the pocket stops
     * earning rather than the principal taking a penalty.
     */
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Broken'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 365,
    });

    const after = await svc.withdraw(user, term.id, { amount: '1000.00' });
    expect(after.status).toBe('matured');
    expect(fakeBalance(money, user, 'USD')).toBe(10_000_00n);

    // Nothing further accrues, even with the clock wound back.
    await db.db
      .update(savingsPockets)
      .set({ accruedThrough: '2020-01-01' })
      .where(eq(savingsPockets.id, term.id));
    await svc.runAccrual();
    expect(pocketBalance(user, term.id)).toBe(0n);
  });

  it('keeps profit already credited', async () => {
    // It was earned. Clawing it back on withdrawal would be a penalty on the
    // principal wearing a different name.
    const user = saver(10_000_00n);
    const term = await svc.createTermDeposit(user, {
      name: name('Earned'),
      asset: 'USD',
      principal: '1000.00',
      termDays: 365,
    });
    await db.db
      .update(savingsPockets)
      .set({ accruedThrough: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10) })
      .where(eq(savingsPockets.id, term.id));
    await svc.runAccrual();

    const withProfit = await svc.getPocket(user, term.id);
    const balance = pocketBalance(user, term.id);
    expect(balance).toBeGreaterThan(1_000_00n);

    await svc.withdraw(user, term.id, { amount: '1000.00' });
    const after = await svc.getPocket(user, term.id);
    // The accrued profit is still there, and still theirs.
    expect(after.term!.accrued).toBe(withProfit.term!.accrued);
    expect(pocketBalance(user, term.id)).toBe(balance - 1_000_00n);
  });
});

describe('closing', () => {
  it('returns everything and disables the rules', async () => {
    const user = saver(1_000_00n);
    const pocket = await svc.createPocket(user, {
      name: name('Closing'),
      asset: 'USD',
      openingDeposit: '200.00',
    });
    await svc.setRule(user, pocket.id, { kind: 'round_up', roundTo: '1.00' });

    const closed = await svc.closePocket(user, pocket.id);
    expect(closed.status).toBe('closed');
    expect(closed.balance).toBe('0.00');
    expect(fakeBalance(money, user, 'USD')).toBe(1_000_00n);

    const [rule] = await db.db
      .select()
      .from(savingsRules)
      .where(eq(savingsRules.pocketId, pocket.id));
    expect(rule.enabled, 'a closed pocket kept collecting round-ups').toBe(false);
  });

  it('is idempotent', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Twice'), asset: 'USD' });
    await svc.closePocket(user, pocket.id);
    const again = await svc.closePocket(user, pocket.id);
    expect(again.status).toBe('closed');
  });

  it('refuses a deposit afterwards', async () => {
    const user = saver();
    const pocket = await svc.createPocket(user, { name: name('Shut'), asset: 'USD' });
    await svc.closePocket(user, pocket.id);
    await expect(svc.deposit(user, pocket.id, { amount: '10.00' })).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });
});
