/**
 * The arithmetic behind savings: round-ups, profit projection, daily accrual.
 *
 * Pure and integer-only (ADR-006). Kept apart from the service because these
 * are the parts where being wrong is silent — a round-up that takes too much,
 * an accrual that pays a day twice, a projection that promises more than the
 * job will credit — and because none of them needs a database to be proved.
 */

/** Basis points denominator. 10,000 bps = 100%. */
const BPS = 10_000n;

/** Days in the year used for daily accrual. */
export const ACCRUAL_YEAR_DAYS = 365n;

/**
 * How much a payment rounds up by.
 *
 * `roundTo` is a multiple in minor units — 100 means "to the nearest 1.00" —
 * rather than a fixed currency assumption, so a JPY user (scale 0) and a KWD
 * user (scale 3) both get something sensible.
 *
 * Returns 0 when the amount is already on the boundary. That is the case worth
 * naming: rounding 5.00 up to 6.00 would be a *surcharge*, not a round-up, and
 * a user who noticed would be right to call it one.
 */
export function roundUpMinor(amountMinor: bigint, roundToMinor: bigint): bigint {
  if (roundToMinor <= 0n) return 0n;
  if (amountMinor <= 0n) return 0n;
  const remainder = amountMinor % roundToMinor;
  return remainder === 0n ? 0n : roundToMinor - remainder;
}

/**
 * The round-up actually taken, after the user's own ceiling.
 *
 * The ceiling is not decoration. Rounding a 0.01 payment to the nearest 100.00
 * moves 99.99 out of somebody's wallet to save them a penny, which is a feature
 * behaving exactly as specified and completely unacceptable.
 *
 * Capped rather than skipped when it would exceed the ceiling: saving the
 * maximum they agreed to is closer to what they asked for than saving nothing.
 */
export function cappedRoundUp(
  amountMinor: bigint,
  roundToMinor: bigint,
  maxMinor: bigint,
): bigint {
  const raw = roundUpMinor(amountMinor, roundToMinor);
  if (raw <= 0n) return 0n;
  return raw > maxMinor ? maxMinor : raw;
}

/**
 * Profit for one day on a principal, at an annual rate in basis points.
 *
 * Simple interest on the **principal**, not compound on the balance, and §3c
 * settled why: "accrual runs on the pocket balance at period start, never on a
 * running total mid-period, so a deposit made today cannot earn a full day's
 * profit". Compounding daily would also make the projection shown at creation a
 * lie, because it is computed the simple way.
 *
 * Truncates. A daily accrual that rounded up would pay a fraction of a minor
 * unit more every day, forever, on every deposit in the platform — the kind of
 * rounding decision that is invisible per row and material in aggregate.
 */
export function dailyProfitMinor(principalMinor: bigint, rateBps: number): bigint {
  if (principalMinor <= 0n || rateBps <= 0) return 0n;
  return (principalMinor * BigInt(rateBps)) / (BPS * ACCRUAL_YEAR_DAYS);
}

/**
 * What a term deposit will have paid at maturity — the figure screen 56 shows.
 *
 * Deliberately computed as `dailyProfit × days` rather than the closed form
 * `principal × rate × days / 365`. The two differ by the truncation on each
 * day, and the *projection must match what the job will actually credit*. A
 * card promising 12.45 while the accrual pays 12.40 is a broken promise that
 * nobody would find until the term ended.
 */
export function projectedProfitMinor(
  principalMinor: bigint,
  rateBps: number,
  termDays: number,
): bigint {
  if (termDays <= 0) return 0n;
  return dailyProfitMinor(principalMinor, rateBps) * BigInt(termDays);
}

/**
 * Whole days between two dates, by UTC calendar day.
 *
 * Calendar days rather than elapsed milliseconds, because accrual is a daily
 * event keyed on a date. Using elapsed time would make a job that ran at 23:59
 * and again at 00:01 see "zero days" and credit nothing, while one that ran at
 * 00:01 and again at 23:59 would see one day and credit twice.
 */
export function utcDaysBetween(from: Date, to: Date): number {
  const a = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const b = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Math.floor((b - a) / 86_400_000);
}

/** `YYYY-MM-DD` in UTC — the `periodKey` half of `accrual:<pocketId>:<periodKey>`. */
export function periodKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The next run time for an auto-save rule, from the last one. */
export function nextRun(from: Date, cadence: 'daily' | 'weekly' | 'monthly'): Date {
  const next = new Date(from.getTime());
  if (cadence === 'daily') next.setUTCDate(next.getUTCDate() + 1);
  else if (cadence === 'weekly') next.setUTCDate(next.getUTCDate() + 7);
  else {
    /*
     * Month arithmetic, with the end-of-month case handled.
     *
     * `setUTCMonth(+1)` on 31 January gives 3 March, because 31 February
     * overflows. An auto-save set up on the 31st would then drift to the 3rd
     * and stay there. Clamping to the last day of the target month keeps a
     * monthly rule monthly.
     */
    const day = next.getUTCDate();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const lastDay = new Date(
      Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0),
    ).getUTCDate();
    next.setUTCDate(Math.min(day, lastDay));
  }
  return next;
}
