import { DomainError, ErrorCode } from '@finfusion/dto';
import type { PlanInterval } from '../db/schema.js';
import { divRoundHalfUp } from '../acquiring/pricing.js';

/**
 * A subscription's arithmetic and its calendar, as pure functions over bigint
 * minor units and `Date`s — no I/O, so every rule here is a table test.
 *
 * ## Periods are counted from an anchor, never from the last period
 *
 * A monthly plan started on 31 January renews on 28 (or 29) February, then on
 * **31** March — not on 28 March, which is where adding a month to the previous
 * renewal would leave it for ever after. So every boundary is `anchor + n
 * intervals`, with the day of the month clamped to the length of the month it
 * lands in. The anchor moves only when a plan change starts a new period.
 *
 * ## The sandbox clock
 *
 * When a day is shorter than a real one (`MERCHANT_SANDBOX_DAY_SECONDS`,
 * ADR-014 §6), there is no calendar to clamp to: a month is 30 sandbox days and
 * a year 365, so a monthly plan renews every thirty minutes at 60 s a day and
 * the whole lifecycle — trial, renewals, dunning — can be watched in a sitting.
 */

export interface Cadence {
  interval: PlanInterval;
  intervalCount: number;
}

export interface BillingClock {
  /** Milliseconds in one (possibly sandbox) day. */
  dayMs: number;
  /** True when a day is shorter than a real one. */
  accelerated: boolean;
}

/** An interval's length in days, on the sandbox clock — and for `day`/`week` on any clock. */
export const INTERVAL_DAYS: Record<PlanInterval, number> = { day: 1, week: 7, month: 30, year: 365 };

/** How long before a trial ends the customer is told what will be charged. */
export const TRIAL_NOTICE_DAYS = 3;

/** The default dunning schedule: retries 1, 3, 5 and 7 days after the first failure. */
export const DEFAULT_RETRY_DAYS: readonly number[] = [1, 3, 5, 7];

/** An unstarted subscription lapses after this long (real time — a person has to act). */
export const INCOMPLETE_TTL_MS = 24 * 60 * 60_000;

/** `date` plus `months` calendar months, the day clamped to the month it lands in, the time of day kept. */
export function addMonthsClamped(date: Date, months: number): Date {
  const total = date.getUTCMonth() + months;
  const year = date.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(date.getUTCDate(), daysInMonth),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

/** The `n`-th period boundary after `anchor` (n = 0 is the anchor itself). */
export function boundary(anchor: Date, cadence: Cadence, n: number, clock: BillingClock): Date {
  if (!Number.isInteger(n) || n < 0) throw new Error('boundary: n must be a non-negative integer');
  const units = n * cadence.intervalCount;
  if (clock.accelerated || cadence.interval === 'day' || cadence.interval === 'week') {
    const days = units * INTERVAL_DAYS[cadence.interval];
    return new Date(anchor.getTime() + days * (clock.accelerated ? clock.dayMs : 86_400_000));
  }
  return addMonthsClamped(anchor, cadence.interval === 'year' ? units * 12 : units);
}

/** The nominal length of one period in milliseconds — for estimates, never for billing. */
export function nominalPeriodMs(cadence: Cadence, clock: BillingClock): number {
  const day = clock.accelerated ? clock.dayMs : 86_400_000;
  return cadence.intervalCount * INTERVAL_DAYS[cadence.interval] * day;
}

/**
 * The first boundary strictly after `after` — the end of the period that
 * follows the one ending at `after`. Jumps close by estimate and then steps,
 * so a subscription that has renewed daily for years costs a few iterations.
 */
export function nextBoundaryAfter(anchor: Date, cadence: Cadence, after: Date, clock: BillingClock): Date {
  const estimate = Math.floor((after.getTime() - anchor.getTime()) / nominalPeriodMs(cadence, clock));
  let n = Math.max(1, estimate - 2);
  while (boundary(anchor, cadence, n, clock).getTime() <= after.getTime()) n++;
  return boundary(anchor, cadence, n, clock);
}

/** The amount for one period: the plan's price times the quantity. */
export function grossFor(planAmountMinor: bigint, quantity: number): bigint {
  return planAmountMinor * BigInt(quantity);
}

/** When the trial-ending notice goes: three days before the end, or at once for a shorter trial. */
export function trialNoticeAt(trialStart: Date, trialEnd: Date, dayMs: number): Date {
  const at = trialEnd.getTime() - TRIAL_NOTICE_DAYS * dayMs;
  return new Date(Math.max(at, trialStart.getTime()));
}

export interface RenewalCharge {
  /** Credit used (positive) or a carried debt added (negative). */
  balanceAppliedMinor: bigint;
  /** What to charge now. Zero when credit covers the whole period. */
  dueMinor: bigint;
  /** The subscription's balance once this period is billed. */
  balanceAfterMinor: bigint;
}

/**
 * What a renewal charges, given the subscription's balance.
 *
 * Credit is used first — but never so much that what is left to charge falls
 * below the minimum charge, which no payment can be for: the remainder of the
 * credit is kept for the next period instead. A debt (a plan change worth less
 * than the minimum to charge on its own) is added to the period.
 */
export function renewalCharge(grossMinor: bigint, balanceMinor: bigint, minimumMinor: bigint): RenewalCharge {
  if (grossMinor < minimumMinor) throw new Error('renewalCharge: a period cannot cost less than the minimum charge');
  if (balanceMinor <= 0n) {
    return { balanceAppliedMinor: balanceMinor, dueMinor: grossMinor - balanceMinor, balanceAfterMinor: 0n };
  }
  if (balanceMinor >= grossMinor) {
    return { balanceAppliedMinor: grossMinor, dueMinor: 0n, balanceAfterMinor: balanceMinor - grossMinor };
  }
  const due = grossMinor - balanceMinor;
  if (due >= minimumMinor) return { balanceAppliedMinor: balanceMinor, dueMinor: due, balanceAfterMinor: 0n };
  const applied = grossMinor - minimumMinor;
  return { balanceAppliedMinor: applied, dueMinor: minimumMinor, balanceAfterMinor: balanceMinor - applied };
}

export interface ProrationInput {
  oldGrossMinor: bigint;
  newGrossMinor: bigint;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
  balanceMinor: bigint;
  /** True when the new plan bills on a different cadence: a new period starts now, charged in full. */
  resetsPeriod: boolean;
  minimumMinor: bigint;
}

export interface Proration {
  /** The unused part of the old plan, credited. */
  unusedMinor: bigint;
  /** What the new plan costs for the rest of this period (or for a whole new period). */
  newChargeMinor: bigint;
  /** `newCharge − unused − balance`: positive is owed, negative is the customer's credit. */
  netMinor: bigint;
  /**
   * `charge` — net is at least the minimum: charge it now, and switch when it succeeds.
   * `carry`  — owed, but below the minimum: switch now, add it to the next renewal.
   * `credit` — nothing owed: switch now, keep the credit for the next renewal.
   */
  action: 'charge' | 'carry' | 'credit';
  /** The balance after the switch (for `charge`, once the charge succeeds). */
  balanceAfterMinor: bigint;
}

/**
 * The money side of switching plans part-way through a period — the rule a
 * customer can check: they get back what they had not used of the old plan, and
 * pay for what is left of the period on the new one, both in proportion to the
 * time left, to the millisecond, each rounded half up once.
 */
export function prorate(input: ProrationInput): Proration {
  const total = BigInt(input.periodEnd.getTime() - input.periodStart.getTime());
  if (total <= 0n) throw new Error('prorate: the period must have a length');
  const leftRaw = BigInt(input.periodEnd.getTime() - input.now.getTime());
  const left = leftRaw < 0n ? 0n : leftRaw > total ? total : leftRaw;
  const unusedMinor = divRoundHalfUp(input.oldGrossMinor * left, total);
  const newChargeMinor = input.resetsPeriod ? input.newGrossMinor : divRoundHalfUp(input.newGrossMinor * left, total);
  const netMinor = newChargeMinor - unusedMinor - input.balanceMinor;
  if (netMinor >= input.minimumMinor) return { unusedMinor, newChargeMinor, netMinor, action: 'charge', balanceAfterMinor: 0n };
  if (netMinor > 0n) return { unusedMinor, newChargeMinor, netMinor, action: 'carry', balanceAfterMinor: -netMinor };
  return { unusedMinor, newChargeMinor, netMinor, action: 'credit', balanceAfterMinor: -netMinor };
}

/**
 * When to try a failed charge again: `retryDays[k-1]` days after the **first**
 * failure, where `k` is how many attempts have failed so far — or null when
 * the schedule is used up and the subscription ends.
 */
export function nextRetryAt(firstFailedAt: Date, failures: number, retryDays: readonly number[], dayMs: number): Date | null {
  if (failures < 1) throw new Error('nextRetryAt: called before any failure');
  if (failures > retryDays.length) return null;
  return new Date(firstFailedAt.getTime() + retryDays[failures - 1] * dayMs);
}

/** A business's retry schedule: 1–6 days, each 1–30, strictly increasing. */
export function parseRetryDays(raw: unknown): number[] {
  const bad = (message: string): never => {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, message, [{ field: 'retryDays', issue: 'malformed' }]);
  };
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 6) return bad('retryDays must list 1 to 6 days');
  const days = raw.map((d) => (typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 30 ? d : bad('Each retry day must be a whole number from 1 to 30')));
  for (let i = 1; i < days.length; i++) if (days[i] <= days[i - 1]) bad('Retry days must go up — each later than the one before');
  return days;
}

/**
 * One period's price as a monthly figure, for MRR: a year is a twelfth, a week
 * 52/12, a day 365/12. Rounded half up once, per subscription.
 */
export function monthlyEquivalentMinor(grossMinor: bigint, cadence: Cadence): bigint {
  const count = BigInt(cadence.intervalCount);
  switch (cadence.interval) {
    case 'day':
      return divRoundHalfUp(grossMinor * 365n, 12n * count);
    case 'week':
      return divRoundHalfUp(grossMinor * 52n, 12n * count);
    case 'month':
      return divRoundHalfUp(grossMinor, count);
    case 'year':
      return divRoundHalfUp(grossMinor, 12n * count);
  }
}

/** True when two plans bill on the same calendar — a switch between them keeps the period. */
export function sameCadence(a: Cadence, b: Cadence): boolean {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}
