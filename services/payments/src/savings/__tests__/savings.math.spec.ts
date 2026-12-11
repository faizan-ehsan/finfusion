import { describe, expect, it } from 'vitest';
import {
  ACCRUAL_YEAR_DAYS,
  cappedRoundUp,
  dailyProfitMinor,
  nextRun,
  periodKey,
  projectedProfitMinor,
  roundUpMinor,
  utcDaysBetween,
} from '../savings.math.js';

/**
 * The arithmetic, tested as arithmetic.
 *
 * Every case here is one where being wrong is *silent*: a round-up that takes
 * too much, an accrual that pays a day twice, a projection that promises more
 * than the job credits. None of them would throw, and none would show up in an
 * integration test that only checks a pocket balance went up.
 */

describe('rounding up', () => {
  it('rounds to the next multiple', () => {
    // 4.63 to the nearest 1.00 saves 0.37 — the worked example in §3c.
    expect(roundUpMinor(4_63n, 100n)).toBe(37n);
    expect(roundUpMinor(1n, 100n)).toBe(99n);
    expect(roundUpMinor(99n, 100n)).toBe(1n);
  });

  it('takes nothing when the amount is already on the boundary', () => {
    /*
     * The case worth naming. Rounding 5.00 up to 6.00 would be a *surcharge*,
     * not a round-up, and a user who noticed would be right to call it one.
     */
    expect(roundUpMinor(5_00n, 100n)).toBe(0n);
    expect(roundUpMinor(100n, 100n)).toBe(0n);
    expect(roundUpMinor(1_000n, 500n)).toBe(0n);
  });

  it('works at any multiple, not just 1.00', () => {
    // A JPY user (scale 0) rounding to the nearest 100 yen: 1234 → 1300.
    expect(roundUpMinor(1_234n, 100n)).toBe(66n);
    // And somebody rounding to the nearest 5.00: 12.34 → 15.00, so 2.66.
    // (The first draft asserted 66 here by copying the line above — the two
    // multiples give different answers, which is rather the point of the test.)
    expect(roundUpMinor(12_34n, 500n)).toBe(2_66n);
  });

  it('has nothing to say about zero or a negative', () => {
    expect(roundUpMinor(0n, 100n)).toBe(0n);
    expect(roundUpMinor(-5_00n, 100n)).toBe(0n);
    expect(roundUpMinor(4_63n, 0n)).toBe(0n);
  });

  it('never rounds up by more than the multiple itself', () => {
    // The invariant. A round-up larger than the thing being rounded to would
    // mean the remainder arithmetic is inverted.
    for (const multiple of [1n, 5n, 100n, 500n, 1_000n]) {
      for (let amount = 1n; amount <= 2_000n; amount += 7n) {
        const up = roundUpMinor(amount, multiple);
        expect(up < multiple, `${amount} to ${multiple}`).toBe(true);
        expect((amount + up) % multiple, `${amount} to ${multiple}`).toBe(0n);
      }
    }
  });
});

describe('the round-up ceiling', () => {
  it('caps rather than skipping', () => {
    /*
     * The case the ceiling exists for: a 0.01 payment rounded to the nearest
     * 100.00 would otherwise move 99.99 out of somebody's wallet to save them a
     * penny. A feature behaving exactly as specified and completely
     * unacceptable.
     */
    expect(cappedRoundUp(1n, 100_00n, 5_00n)).toBe(5_00n);
  });

  it('leaves an ordinary round-up alone', () => {
    expect(cappedRoundUp(4_63n, 100n, 5_00n)).toBe(37n);
  });

  it('still takes nothing on a boundary, cap or no cap', () => {
    expect(cappedRoundUp(5_00n, 100n, 5_00n)).toBe(0n);
  });

  it('never exceeds the ceiling, for any input', () => {
    for (let amount = 1n; amount <= 1_000n; amount += 13n) {
      const taken = cappedRoundUp(amount, 100_00n, 2_00n);
      expect(taken <= 2_00n, `${amount}`).toBe(true);
    }
  });
});

describe('daily profit', () => {
  it('computes simple interest on the principal', () => {
    // 1,000.00 at 5% for a day: 100000 * 500 / (10000 * 365) = 13 minor units.
    expect(dailyProfitMinor(1_000_00n, 500)).toBe(13n);
  });

  it('truncates rather than rounding up', () => {
    /*
     * The direction is the assertion. A daily accrual that rounded up would pay
     * a fraction of a minor unit more every day, forever, on every deposit in
     * the platform — invisible per row and material in aggregate.
     *
     * 100.00 at 5% is 10000*500/3650000 = 1.369..., which must become 1.
     */
    expect(dailyProfitMinor(100_00n, 500)).toBe(1n);
  });

  it('pays nothing on a principal too small to earn a minor unit', () => {
    // 1.00 at 5% earns 0.0001 a day. Paying anything would be inventing money;
    // the user sees zero until the principal is large enough, which is honest.
    expect(dailyProfitMinor(1_00n, 500)).toBe(0n);
  });

  it('pays nothing at a zero rate or on nothing', () => {
    expect(dailyProfitMinor(1_000_00n, 0)).toBe(0n);
    expect(dailyProfitMinor(0n, 500)).toBe(0n);
    expect(dailyProfitMinor(-1_000_00n, 500)).toBe(0n);
  });

  it('uses a 365-day year', () => {
    // Stated so a change to 360 (some markets use it) is a deliberate edit
    // rather than a silent shift in everybody's returns.
    expect(ACCRUAL_YEAR_DAYS).toBe(365n);
    // A full year of daily accrual approaches the annual rate from below,
    // because each day truncates.
    const annual = dailyProfitMinor(1_000_00n, 500) * 365n;
    expect(annual).toBeLessThanOrEqual(5_000n);
    expect(annual).toBeGreaterThan(4_500n);
  });
});

describe('projected profit', () => {
  it('matches exactly what the accrual job will credit', () => {
    /*
     * The most important test in this file.
     *
     * Screen 56 shows a projection at creation. If it were computed the closed
     * way — `principal × rate × days / 365` — it would differ from the sum of
     * truncated daily accruals, and a card promising 12.45 while the job pays
     * 12.40 is a broken promise nobody finds until the term ends.
     */
    const principal = 1_000_00n;
    const rate = 500;
    const days = 90;

    let credited = 0n;
    for (let d = 0; d < days; d++) credited += dailyProfitMinor(principal, rate);

    expect(projectedProfitMinor(principal, rate, days)).toBe(credited);
  });

  it('differs from the naive closed form, which is the point', () => {
    // Demonstrates that the two really are different, so the test above is not
    // asserting a coincidence.
    const principal = 100_00n;
    const naive = (principal * 500n * 90n) / (10_000n * 365n);
    expect(projectedProfitMinor(principal, 500, 90)).not.toBe(naive);
  });

  it('projects nothing for a zero-length term', () => {
    expect(projectedProfitMinor(1_000_00n, 500, 0)).toBe(0n);
    expect(projectedProfitMinor(1_000_00n, 500, -5)).toBe(0n);
  });
});

describe('calendar days', () => {
  it('counts by UTC date, not elapsed time', () => {
    /*
     * Accrual is a daily event keyed on a date. Counting elapsed milliseconds
     * would make a job that ran at 23:59 and again at 00:01 see zero days and
     * credit nothing, while one running at 00:01 and again at 23:59 would see
     * one day and credit twice.
     */
    const late = new Date('2026-03-01T23:59:00Z');
    const earlyNext = new Date('2026-03-02T00:01:00Z');
    expect(utcDaysBetween(late, earlyNext)).toBe(1);

    const early = new Date('2026-03-01T00:01:00Z');
    const lateSame = new Date('2026-03-01T23:59:00Z');
    expect(utcDaysBetween(early, lateSame)).toBe(0);
  });

  it('spans months and leap days', () => {
    expect(utcDaysBetween(new Date('2026-01-31T00:00:00Z'), new Date('2026-02-01T00:00:00Z'))).toBe(1);
    // 2028 is a leap year.
    expect(utcDaysBetween(new Date('2028-02-28T00:00:00Z'), new Date('2028-03-01T00:00:00Z'))).toBe(2);
  });

  it('is negative when the dates are the other way round', () => {
    // So a caller comparing "accrued through" against "today" cannot silently
    // credit days for a clock that went backwards.
    expect(utcDaysBetween(new Date('2026-03-02T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))).toBe(-1);
  });
});

describe('period keys', () => {
  it('is the UTC date, which is the accrual idempotency half', () => {
    expect(periodKey(new Date('2026-03-01T23:59:00Z'))).toBe('2026-03-01');
    expect(periodKey(new Date('2026-03-02T00:00:00Z'))).toBe('2026-03-02');
  });

  it('gives one key per day whatever the time', () => {
    // The property `accrual:<pocketId>:<periodKey>` depends on: a job that
    // ticks hourly must produce the same key all day.
    const keys = new Set(
      [0, 6, 12, 18, 23].map((h) => periodKey(new Date(Date.UTC(2026, 2, 1, h)))),
    );
    expect(keys.size).toBe(1);
  });
});

describe('auto-save cadence', () => {
  it('advances a day and a week', () => {
    expect(periodKey(nextRun(new Date('2026-03-01T09:00:00Z'), 'daily'))).toBe('2026-03-02');
    expect(periodKey(nextRun(new Date('2026-03-01T09:00:00Z'), 'weekly'))).toBe('2026-03-08');
  });

  it('advances a month', () => {
    expect(periodKey(nextRun(new Date('2026-03-15T09:00:00Z'), 'monthly'))).toBe('2026-04-15');
  });

  it('clamps the end of a month instead of drifting', () => {
    /*
     * `setUTCMonth(+1)` on 31 January gives 3 March, because 31 February
     * overflows — and an auto-save set up on the 31st would then drift to the
     * 3rd and stay there for the rest of the user's life.
     */
    expect(periodKey(nextRun(new Date('2026-01-31T09:00:00Z'), 'monthly'))).toBe('2026-02-28');
    expect(periodKey(nextRun(new Date('2026-03-31T09:00:00Z'), 'monthly'))).toBe('2026-04-30');
    // And a leap February takes the 29th.
    expect(periodKey(nextRun(new Date('2028-01-31T09:00:00Z'), 'monthly'))).toBe('2028-02-29');
  });

  it('always moves forward', () => {
    // A cadence that returned a time in the past would make the worker run the
    // same rule every tick — the failure P4.3 hit on the scheduler.
    const from = new Date('2026-03-31T09:00:00Z');
    for (const cadence of ['daily', 'weekly', 'monthly'] as const) {
      expect(nextRun(from, cadence).getTime(), cadence).toBeGreaterThan(from.getTime());
    }
  });

  it('keeps the time of day, so a monthly rule does not creep', () => {
    const next = nextRun(new Date('2026-03-15T09:30:00Z'), 'monthly');
    expect(next.toISOString()).toContain('T09:30:00');
  });
});
