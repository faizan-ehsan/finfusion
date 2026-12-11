import { describe, expect, it } from 'vitest';
import { DomainError } from '@finfusion/dto';
import {
  addMonthsClamped,
  boundary,
  DEFAULT_RETRY_DAYS,
  grossFor,
  monthlyEquivalentMinor,
  nextBoundaryAfter,
  nextRetryAt,
  parseRetryDays,
  prorate,
  renewalCharge,
  sameCadence,
  trialNoticeAt,
} from '../billing.js';

const REAL = { dayMs: 86_400_000, accelerated: false };
const SANDBOX = { dayMs: 60_000, accelerated: true };
const at = (s: string) => new Date(s);
const MIN = 50n; // 0.50 in a 2-decimal currency

function issue(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError) return e.details?.[0]?.issue;
    throw e;
  }
  return undefined;
}

describe('the billing calendar', () => {
  it('clamps a month to the month it lands in, and keeps the time of day', () => {
    expect(addMonthsClamped(at('2026-01-31T09:15:00Z'), 1).toISOString()).toBe('2026-02-28T09:15:00.000Z');
    expect(addMonthsClamped(at('2028-01-31T09:15:00Z'), 1).toISOString()).toBe('2028-02-29T09:15:00.000Z');
    expect(addMonthsClamped(at('2026-11-30T00:00:00Z'), 3).toISOString()).toBe('2027-02-28T00:00:00.000Z');
    expect(addMonthsClamped(at('2026-03-31T00:00:00Z'), -1).toISOString()).toBe('2026-02-28T00:00:00.000Z');
  });

  it('counts every boundary from the anchor, so 31 January renews on 31 March, not 28', () => {
    const anchor = at('2026-01-31T10:00:00Z');
    const monthly = { interval: 'month' as const, intervalCount: 1 };
    expect(boundary(anchor, monthly, 1, REAL).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(boundary(anchor, monthly, 2, REAL).toISOString()).toBe('2026-03-31T10:00:00.000Z');
    expect(boundary(anchor, monthly, 3, REAL).toISOString()).toBe('2026-04-30T10:00:00.000Z');
    // The next boundary after February's is March's — from the anchor, not from the 28th.
    expect(nextBoundaryAfter(anchor, monthly, at('2026-02-28T10:00:00Z'), REAL).toISOString()).toBe('2026-03-31T10:00:00.000Z');
  });

  it('bills a year on 29 February to 28 February, then back to 29 February in a leap year', () => {
    const anchor = at('2028-02-29T00:00:00Z');
    const yearly = { interval: 'year' as const, intervalCount: 1 };
    expect(boundary(anchor, yearly, 1, REAL).toISOString()).toBe('2029-02-28T00:00:00.000Z');
    expect(boundary(anchor, yearly, 4, REAL).toISOString()).toBe('2032-02-29T00:00:00.000Z');
  });

  it('counts days and weeks as days on any clock, and months as 30 sandbox days on the sandbox', () => {
    const anchor = at('2026-10-05T00:00:00Z');
    expect(boundary(anchor, { interval: 'week', intervalCount: 2 }, 1, REAL).toISOString()).toBe('2026-10-19T00:00:00.000Z');
    expect(boundary(anchor, { interval: 'day', intervalCount: 1 }, 3, SANDBOX).getTime() - anchor.getTime()).toBe(3 * 60_000);
    expect(boundary(anchor, { interval: 'month', intervalCount: 1 }, 1, SANDBOX).getTime() - anchor.getTime()).toBe(30 * 60_000);
    expect(boundary(anchor, { interval: 'year', intervalCount: 1 }, 1, SANDBOX).getTime() - anchor.getTime()).toBe(365 * 60_000);
  });

  it('finds the next boundary after years of daily renewals without walking every one', () => {
    const anchor = at('2020-01-01T00:00:00Z');
    const daily = { interval: 'day' as const, intervalCount: 1 };
    expect(nextBoundaryAfter(anchor, daily, at('2026-10-05T00:00:00Z'), REAL).toISOString()).toBe('2026-10-06T00:00:00.000Z');
    // Just after a boundary is still inside that period.
    expect(nextBoundaryAfter(anchor, daily, at('2026-10-05T00:00:01Z'), REAL).toISOString()).toBe('2026-10-06T00:00:00.000Z');
  });

  it('refuses a negative boundary index', () => {
    expect(() => boundary(new Date(), { interval: 'day', intervalCount: 1 }, -1, REAL)).toThrow();
  });

  it('gives notice three days before a trial ends, or at once for a shorter trial', () => {
    const start = at('2026-10-01T00:00:00Z');
    expect(trialNoticeAt(start, at('2026-10-15T00:00:00Z'), REAL.dayMs).toISOString()).toBe('2026-10-12T00:00:00.000Z');
    expect(trialNoticeAt(start, at('2026-10-02T00:00:00Z'), REAL.dayMs).toISOString()).toBe('2026-10-01T00:00:00.000Z');
  });

  it('compares cadences', () => {
    expect(sameCadence({ interval: 'month', intervalCount: 1 }, { interval: 'month', intervalCount: 1 })).toBe(true);
    expect(sameCadence({ interval: 'month', intervalCount: 1 }, { interval: 'month', intervalCount: 3 })).toBe(false);
    expect(sameCadence({ interval: 'month', intervalCount: 12 }, { interval: 'year', intervalCount: 1 })).toBe(false);
  });
});

describe('what a renewal charges', () => {
  it('charges the price times the quantity with no balance', () => {
    expect(grossFor(999n, 3)).toBe(2997n);
    expect(renewalCharge(1000n, 0n, MIN)).toEqual({ balanceAppliedMinor: 0n, dueMinor: 1000n, balanceAfterMinor: 0n });
  });

  it('uses credit first, and keeps what is left', () => {
    expect(renewalCharge(1000n, 300n, MIN)).toEqual({ balanceAppliedMinor: 300n, dueMinor: 700n, balanceAfterMinor: 0n });
    expect(renewalCharge(1000n, 2500n, MIN)).toEqual({ balanceAppliedMinor: 1000n, dueMinor: 0n, balanceAfterMinor: 1500n });
  });

  it('never leaves less than the minimum charge to collect — the rest of the credit waits', () => {
    // 10.00 owed, 9.80 of credit: charging 0.20 is impossible, so 0.50 is charged and 0.30 stays.
    expect(renewalCharge(1000n, 980n, MIN)).toEqual({ balanceAppliedMinor: 950n, dueMinor: 50n, balanceAfterMinor: 30n });
  });

  it('adds a carried debt to the period', () => {
    expect(renewalCharge(1000n, -20n, MIN)).toEqual({ balanceAppliedMinor: -20n, dueMinor: 1020n, balanceAfterMinor: 0n });
  });

  it('refuses a period cheaper than the minimum charge', () => {
    expect(() => renewalCharge(10n, 0n, MIN)).toThrow();
  });
});

describe('proration', () => {
  const start = at('2026-10-01T00:00:00Z');
  const end = at('2026-10-31T00:00:00Z');
  const half = at('2026-10-16T00:00:00Z');

  it('credits the unused half of the old plan and charges the rest of the period on the new one', () => {
    // 10.00 → 30.00 halfway: 5.00 back, 15.00 for the rest, 10.00 to charge now.
    const p = prorate({ oldGrossMinor: 1000n, newGrossMinor: 3000n, periodStart: start, periodEnd: end, now: half, balanceMinor: 0n, resetsPeriod: false, minimumMinor: MIN });
    expect(p).toEqual({ unusedMinor: 500n, newChargeMinor: 1500n, netMinor: 1000n, action: 'charge', balanceAfterMinor: 0n });
  });

  it('turns a downgrade into credit for the next renewal', () => {
    const p = prorate({ oldGrossMinor: 3000n, newGrossMinor: 1000n, periodStart: start, periodEnd: end, now: half, balanceMinor: 0n, resetsPeriod: false, minimumMinor: MIN });
    expect(p).toEqual({ unusedMinor: 1500n, newChargeMinor: 500n, netMinor: -1000n, action: 'credit', balanceAfterMinor: 1000n });
  });

  it('carries a difference too small to charge to the next renewal', () => {
    // 10.00 → 10.40 with one day of thirty left: 0.33 back, 0.35 for the rest, 0.02 owed.
    const p = prorate({
      oldGrossMinor: 1000n,
      newGrossMinor: 1040n,
      periodStart: start,
      periodEnd: end,
      now: at('2026-10-30T00:00:00Z'),
      balanceMinor: 0n,
      resetsPeriod: false,
      minimumMinor: MIN,
    });
    expect(p).toEqual({ unusedMinor: 33n, newChargeMinor: 35n, netMinor: 2n, action: 'carry', balanceAfterMinor: -2n });
  });

  it('charges a new period in full when the cadence changes, less what the old one had left', () => {
    // Monthly 10.00 → yearly 100.00 halfway: 100.00 − 5.00.
    const p = prorate({ oldGrossMinor: 1000n, newGrossMinor: 10000n, periodStart: start, periodEnd: end, now: half, balanceMinor: 0n, resetsPeriod: true, minimumMinor: MIN });
    expect(p).toEqual({ unusedMinor: 500n, newChargeMinor: 10000n, netMinor: 9500n, action: 'charge', balanceAfterMinor: 0n });
  });

  it('takes an existing balance into account, both ways', () => {
    const base = { oldGrossMinor: 1000n, newGrossMinor: 3000n, periodStart: start, periodEnd: end, now: half, resetsPeriod: false, minimumMinor: MIN };
    expect(prorate({ ...base, balanceMinor: 200n }).netMinor).toBe(800n);
    expect(prorate({ ...base, balanceMinor: -30n }).netMinor).toBe(1030n);
  });

  it('treats a switch at the very end, or before the start, as no time left or all of it', () => {
    const base = { oldGrossMinor: 1000n, newGrossMinor: 3000n, periodStart: start, periodEnd: end, balanceMinor: 0n, resetsPeriod: false, minimumMinor: MIN };
    expect(prorate({ ...base, now: at('2026-11-05T00:00:00Z') })).toMatchObject({ unusedMinor: 0n, newChargeMinor: 0n, action: 'credit' });
    expect(prorate({ ...base, now: at('2026-09-01T00:00:00Z') })).toMatchObject({ unusedMinor: 1000n, newChargeMinor: 3000n, netMinor: 2000n });
  });

  it('rounds each side half up, once', () => {
    // A third of a period left: 10.00/3 = 3.333… → 3.33; 20.00/3 = 6.666… → 6.67.
    const p = prorate({
      oldGrossMinor: 1000n,
      newGrossMinor: 2000n,
      periodStart: at('2026-10-01T00:00:00Z'),
      periodEnd: at('2026-10-04T00:00:00Z'),
      now: at('2026-10-03T00:00:00Z'),
      balanceMinor: 0n,
      resetsPeriod: false,
      minimumMinor: MIN,
    });
    expect([p.unusedMinor, p.newChargeMinor, p.netMinor]).toEqual([333n, 667n, 334n]);
  });

  it('refuses a period with no length', () => {
    expect(() => prorate({ oldGrossMinor: 1n, newGrossMinor: 1n, periodStart: start, periodEnd: start, now: start, balanceMinor: 0n, resetsPeriod: false, minimumMinor: MIN })).toThrow();
  });
});

describe('dunning', () => {
  const first = at('2026-10-01T00:00:00Z');

  it('retries on the schedule, counted from the first failure, and stops when it is used up', () => {
    const days = DEFAULT_RETRY_DAYS;
    expect(nextRetryAt(first, 1, days, REAL.dayMs)?.toISOString()).toBe('2026-10-02T00:00:00.000Z');
    expect(nextRetryAt(first, 2, days, REAL.dayMs)?.toISOString()).toBe('2026-10-04T00:00:00.000Z');
    expect(nextRetryAt(first, 4, days, REAL.dayMs)?.toISOString()).toBe('2026-10-08T00:00:00.000Z');
    expect(nextRetryAt(first, 5, days, REAL.dayMs)).toBeNull();
    expect(() => nextRetryAt(first, 0, days, REAL.dayMs)).toThrow();
  });

  it('runs on the sandbox clock', () => {
    expect(nextRetryAt(first, 1, [2], SANDBOX.dayMs)!.getTime() - first.getTime()).toBe(120_000);
  });

  it('accepts 1–6 increasing days from 1 to 30, and nothing else', () => {
    expect(parseRetryDays([1, 3, 5, 7])).toEqual([1, 3, 5, 7]);
    expect(parseRetryDays([30])).toEqual([30]);
    expect(issue(() => parseRetryDays([]))).toBe('malformed');
    expect(issue(() => parseRetryDays([1, 2, 3, 4, 5, 6, 7]))).toBe('malformed');
    expect(issue(() => parseRetryDays([3, 1]))).toBe('malformed');
    expect(issue(() => parseRetryDays([2, 2]))).toBe('malformed');
    expect(issue(() => parseRetryDays([0]))).toBe('malformed');
    expect(issue(() => parseRetryDays([31]))).toBe('malformed');
    expect(issue(() => parseRetryDays([1.5]))).toBe('malformed');
    expect(issue(() => parseRetryDays('1,3'))).toBe('malformed');
  });
});

describe('monthly recurring revenue', () => {
  it('normalises every cadence to a month', () => {
    expect(monthlyEquivalentMinor(12000n, { interval: 'year', intervalCount: 1 })).toBe(1000n);
    expect(monthlyEquivalentMinor(3000n, { interval: 'month', intervalCount: 3 })).toBe(1000n);
    expect(monthlyEquivalentMinor(1000n, { interval: 'month', intervalCount: 1 })).toBe(1000n);
    expect(monthlyEquivalentMinor(1200n, { interval: 'week', intervalCount: 1 })).toBe(5200n);
    expect(monthlyEquivalentMinor(120n, { interval: 'day', intervalCount: 1 })).toBe(3650n);
  });
});
