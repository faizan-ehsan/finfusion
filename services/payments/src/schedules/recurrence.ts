import { DomainError, ErrorCode } from '@finfusion/dto';

/**
 * When a scheduled payment runs next.
 *
 * ## Why not cron
 *
 * M03 §5 names the column `cron`, and the obvious reading is a five-field cron
 * expression. This implements a structured recurrence instead, deliberately.
 *
 * The decisive case is month-end. "Pay my rent on the 31st" is an ordinary
 * instruction, and cron's answer in a 30-day month is *skip* — `0 9 31 * *`
 * simply does not fire in April, June, September or November. For a rent
 * payment that is a missed payment four times a year, silently. Cron has no way
 * to express "the 31st, or the last day if the month is shorter", because cron
 * was designed for servers that do not care whether February is short.
 *
 * A structured rule can express it, so it does: `dayOfMonth: 31` clamps to the
 * last day of any shorter month.
 *
 * ## Why a timezone, and not just UTC
 *
 * "Every month on the 1st at 9am" means 9am where the person lives. Storing
 * only a UTC instant works until the first daylight-saving transition, after
 * which every run is an hour out — and the user who set it up in winter finds
 * their summer payments leaving at 8am. The rule stores an IANA zone and the
 * wall-clock time; the instant is derived.
 */

export type Frequency = 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface Recurrence {
  freq: Frequency;
  /** Every `interval` periods: 2 + weekly = fortnightly. Ignored for `once`. */
  interval: number;
  /** Local wall-clock hour, 0–23, in `timezone`. */
  hour: number;
  /** Local wall-clock minute, 0–59. */
  minute: number;
  /** IANA zone, e.g. `Asia/Karachi`. */
  timezone: string;
  /** 0=Sunday … 6=Saturday. Required for `weekly`. */
  weekday?: number;
  /** 1–31. Required for `monthly` and `yearly`; clamps to month length. */
  dayOfMonth?: number;
  /** 1–12. Required for `yearly`. */
  month?: number;
}

/** Where the whole schedule begins and ends. */
export interface Window {
  startAt: Date;
  endAt?: Date | null;
  maxOccurrences?: number | null;
  occurrencesSoFar?: number;
}

// --- Timezone primitives ----------------------------------------------------

interface Wall {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let f = partsCache.get(timezone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown timezone: ${timezone}`, [
        { field: 'timezone', issue: 'unknown_timezone' },
      ]);
    }
    partsCache.set(timezone, f);
  }
  return f;
}

/** The wall clock an instant shows in a zone. */
export function wallClockIn(timezone: string, instant: Date): Wall {
  const parts = formatter(timezone).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  // `hour12: false` can render midnight as 24 in some ICU versions.
  const hour = get('hour') % 24;
  return { year: get('year'), month: get('month'), day: get('day'), hour, minute: get('minute') };
}

/** Zone offset in minutes at a given instant (positive east of UTC). */
function offsetMinutes(timezone: string, instant: Date): number {
  const w = wallClockIn(timezone, instant);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  // Seconds are not in the parts, so compare on the minute.
  return (asUtc - Math.floor(instant.getTime() / 60_000) * 60_000) / 60_000;
}

function sameWall(a: Wall, b: Wall): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute
  );
}

/**
 * The instant at which a zone's wall clock reads the given local time.
 *
 * A single offset lookup is not enough, because the offset depends on the
 * answer. Two candidates are derived — one using the offset at the naive
 * instant, one using the offset at that first guess — and then *checked* by
 * rendering them back. Checking is what makes the two awkward cases correct
 * rather than accidental:
 *
 *  - **Fall back**, where the local time exists twice (London 01:30 on 25
 *    October 2026 happens in BST and again in GMT). Both candidates render
 *    correctly, so the **earlier** is chosen — the convention shared by
 *    iCalendar, Temporal's `compatible` mode and Python's `fold=0`, and the one
 *    a person means when they say "1:30am".
 *
 *  - **Spring forward**, where it does not exist at all (London 01:30 on 29
 *    March 2026 — the clocks go 01:00→02:00). Neither candidate renders
 *    correctly, so the **later** is chosen, which lands just past the gap. The
 *    payment happens an hour late rather than not happening, which is the right
 *    trade for money: a missed rent payment is worse than an early one.
 */
export function instantFromWallClock(timezone: string, w: Wall): Date {
  const naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);

  /**
   * Probe the offset on both sides of the day, not only at the naive instant.
   *
   * Probing once is not enough: on a fall-back day the naive instant already
   * sits *past* the transition, so the offset there only ever yields the later
   * of the two possible answers and the earlier one is never even considered.
   * A day either side brackets any real transition.
   */
  const day = 86_400_000;
  const offsets = new Set(
    [naive - day, naive, naive + day].map((t) => offsetMinutes(timezone, new Date(t))),
  );

  const candidates = [...offsets]
    .map((o) => new Date(naive - o * 60_000))
    .sort((a, b) => a.getTime() - b.getTime());

  const valid = candidates.filter((c) => sameWall(wallClockIn(timezone, c), w));
  if (valid.length > 0) return valid[0];
  return candidates[candidates.length - 1];
}

/** Days in a month, 1-indexed month. */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// --- Validation -------------------------------------------------------------

export function assertValidRecurrence(r: Recurrence): void {
  const fail = (message: string, field: string, issue: string): never => {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, message, [{ field, issue }]);
  };

  if (!Number.isInteger(r.interval) || r.interval < 1 || r.interval > 365) {
    fail('Interval must be between 1 and 365', 'interval', 'out_of_range');
  }
  if (!Number.isInteger(r.hour) || r.hour < 0 || r.hour > 23) {
    fail('Hour must be between 0 and 23', 'hour', 'out_of_range');
  }
  if (!Number.isInteger(r.minute) || r.minute < 0 || r.minute > 59) {
    fail('Minute must be between 0 and 59', 'minute', 'out_of_range');
  }
  formatter(r.timezone); // throws on an unknown zone

  if (r.freq === 'weekly') {
    if (!Number.isInteger(r.weekday) || r.weekday! < 0 || r.weekday! > 6) {
      fail('A weekly schedule needs a weekday from 0 (Sunday) to 6', 'weekday', 'required');
    }
  }
  if (r.freq === 'monthly' || r.freq === 'yearly') {
    if (!Number.isInteger(r.dayOfMonth) || r.dayOfMonth! < 1 || r.dayOfMonth! > 31) {
      fail('A monthly schedule needs a day of month from 1 to 31', 'dayOfMonth', 'required');
    }
  }
  if (r.freq === 'yearly') {
    if (!Number.isInteger(r.month) || r.month! < 1 || r.month! > 12) {
      fail('A yearly schedule needs a month from 1 to 12', 'month', 'required');
    }
  }
}

// --- The computation --------------------------------------------------------

/**
 * The first run strictly after `after`, or null when the schedule is finished.
 *
 * `after` is exclusive so that computing the next run *from the one that just
 * fired* cannot return the same instant and execute twice. Exactly-once does
 * not rest on this — the occurrence key and a unique index do — but a function
 * that can return the same answer twice would make every layer above it harder
 * to reason about.
 */
export function nextRun(r: Recurrence, window: Window, after: Date): Date | null {
  assertValidRecurrence(r);

  if (window.maxOccurrences != null && (window.occurrencesSoFar ?? 0) >= window.maxOccurrences) {
    return null;
  }

  // Never run before the schedule starts, whatever `after` says.
  const from = after.getTime() < window.startAt.getTime() ? new Date(window.startAt.getTime() - 1) : after;

  const candidate = r.freq === 'once' ? onceRun(r, window) : recurringRun(r, from);
  if (!candidate) return null;
  if (candidate.getTime() <= from.getTime()) return null;
  if (window.endAt && candidate.getTime() > window.endAt.getTime()) return null;
  return candidate;
}

/**
 * A future-dated payment: the start instant itself, once.
 *
 * `hour`/`minute` are deliberately ignored here. They describe *when in the day*
 * a repeating rule should fire, which only makes sense when the rule names a
 * pattern of dates rather than an instant. A one-off names the instant, and
 * snapping it to the 09:00 default would move a payment the user asked to make
 * at 15:00 — or, if 09:00 has already passed, put it in the past and get the
 * whole schedule rejected as impossible.
 */
function onceRun(_r: Recurrence, window: Window): Date | null {
  if ((window.occurrencesSoFar ?? 0) >= 1) return null;
  return window.startAt;
}

function recurringRun(r: Recurrence, from: Date): Date | null {
  const local = wallClockIn(r.timezone, from);

  switch (r.freq) {
    case 'daily':
      return searchForward(r, from, local, (w, step) => addDays(w, step * r.interval));

    case 'weekly': {
      // Move to the requested weekday in the current week, then step by weeks.
      const currentDow = weekdayOf(r.timezone, from);
      const delta = (r.weekday! - currentDow + 7) % 7;
      const base = addDays(local, delta);
      return searchForward(r, from, base, (w, step) => addDays(w, step * 7 * r.interval));
    }

    case 'monthly':
      return searchForward(r, from, local, (w, step) => addMonths(w, step * r.interval));

    case 'yearly': {
      const base = { ...local, month: r.month! };
      return searchForward(r, from, base, (w, step) => ({ ...w, year: w.year + step * r.interval }));
    }

    default:
      return null;
  }
}

/**
 * Walks candidates forward until one lands strictly after `from`.
 *
 * Bounded at 400 steps: enough for a yearly rule to skip several years of an
 * exhausted window, and small enough that a rule which can never fire fails
 * fast instead of spinning.
 */
function searchForward(
  r: Recurrence,
  from: Date,
  base: Wall,
  advance: (w: Wall, step: number) => Wall,
): Date | null {
  for (let step = 0; step < 400; step++) {
    const w = advance(base, step);
    const clamped = clampDay(r, w);
    const instant = instantFromWallClock(r.timezone, {
      ...clamped,
      hour: r.hour,
      minute: r.minute,
    });
    if (instant.getTime() > from.getTime()) return instant;
  }
  return null;
}

/**
 * Applies the requested day of month, clamped to the month's length.
 *
 * This is the case cron cannot express. "The 31st" in April means the 30th, not
 * "no payment this month".
 */
function clampDay(r: Recurrence, w: Wall): Wall {
  if (r.freq !== 'monthly' && r.freq !== 'yearly') return w;
  const day = Math.min(r.dayOfMonth!, daysInMonth(w.year, w.month));
  return { ...w, day };
}

function addDays(w: Wall, days: number): Wall {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: w.hour,
    minute: w.minute,
  };
}

/**
 * Adds months without letting the day overflow.
 *
 * Naive date arithmetic turns 31 January + 1 month into 3 March. Anchoring on
 * the first of the month and letting `clampDay` apply the requested day keeps
 * "the 31st" meaning the 31st, not "the 3rd of the month after next".
 */
function addMonths(w: Wall, months: number): Wall {
  const total = (w.year * 12 + (w.month - 1)) + months;
  return { ...w, year: Math.floor(total / 12), month: (total % 12) + 1, day: 1 };
}

function weekdayOf(timezone: string, instant: Date): number {
  const w = wallClockIn(timezone, instant);
  return new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
}

/**
 * The occurrence key: the scheduled instant, to the minute.
 *
 * The event contract calls this "the same value must never execute twice", and
 * a unique index on it is what makes that true. Truncated to the minute so a
 * recomputation that differs by milliseconds cannot produce a second key for
 * the same run.
 */
export function occurrenceKey(instant: Date): string {
  return new Date(Math.floor(instant.getTime() / 60_000) * 60_000).toISOString();
}

/** A human summary for the list screen: "Monthly on the 31st at 09:00 PKT". */
export function describe(r: Recurrence): string {
  const time = `${String(r.hour).padStart(2, '0')}:${String(r.minute).padStart(2, '0')}`;
  const every = r.interval === 1 ? '' : ` every ${r.interval}`;
  switch (r.freq) {
    case 'once':
      // No time here: a one-off runs at its `startAt`, which this rule does not
      // carry. The screens show that instant beside the summary.
      return 'Once';
    case 'daily':
      return r.interval === 1 ? `Daily at ${time}` : `Every ${r.interval} days at ${time}`;
    case 'weekly':
      return `${r.interval === 1 ? 'Weekly' : `Every ${r.interval} weeks`} on ${WEEKDAYS[r.weekday!]} at ${time}`;
    case 'monthly':
      return `${r.interval === 1 ? 'Monthly' : `Every${every} months`} on the ${ordinal(r.dayOfMonth!)} at ${time}`;
    case 'yearly':
      return `Yearly on ${ordinal(r.dayOfMonth!)} ${MONTHS[r.month! - 1]} at ${time}`;
  }
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${suffix}`;
}
