import { describe, expect, it } from 'vitest';
import {
  daysInMonth,
  describe as describeRule,
  instantFromWallClock,
  nextRun,
  occurrenceKey,
  wallClockIn,
  type Recurrence,
  type Window,
} from '../recurrence.js';

/**
 * M03 §10 names "schedule next-run" as a unit-test target. It is the right
 * choice: everything here is a case where the obvious implementation is subtly
 * wrong, and the symptom is a payment that silently does not happen.
 */
const rule = (over: Partial<Recurrence> = {}): Recurrence => ({
  freq: 'monthly',
  interval: 1,
  hour: 9,
  minute: 0,
  timezone: 'Asia/Karachi',
  dayOfMonth: 1,
  ...over,
});

const window = (over: Partial<Window> = {}): Window => ({
  startAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

/** The wall clock a computed instant shows in the rule's own zone. */
const localOf = (r: Recurrence, at: Date) => wallClockIn(r.timezone, at);

describe('Month-end — the case cron cannot express', () => {
  it('pays on the 31st in months that have one', () => {
    const r = rule({ dayOfMonth: 31 });
    const next = nextRun(r, window(), new Date('2026-01-15T00:00:00Z'))!;
    expect(localOf(r, next)).toMatchObject({ year: 2026, month: 1, day: 31, hour: 9 });
  });

  it('clamps to the last day in a short month rather than skipping it', () => {
    // `0 9 31 * *` simply does not fire in February. For a rent payment that is
    // a missed payment, silently.
    const r = rule({ dayOfMonth: 31 });
    const next = nextRun(r, window(), new Date('2026-02-01T00:00:00Z'))!;
    expect(localOf(r, next)).toMatchObject({ year: 2026, month: 2, day: 28 });
  });

  it('handles a leap February', () => {
    const r = rule({ dayOfMonth: 31 });
    const next = nextRun(r, window({ startAt: new Date('2028-01-01T00:00:00Z') }), new Date('2028-02-01T00:00:00Z'))!;
    expect(localOf(r, next)).toMatchObject({ year: 2028, month: 2, day: 29 });
  });

  it('returns to the 31st the month after clamping — the rule is not rewritten', () => {
    const r = rule({ dayOfMonth: 31 });
    const feb = nextRun(r, window(), new Date('2026-02-01T00:00:00Z'))!;
    expect(localOf(r, feb).day).toBe(28);
    const mar = nextRun(r, window(), feb)!;
    // Naive month arithmetic on the clamped date would give 28 March forever.
    expect(localOf(r, mar)).toMatchObject({ month: 3, day: 31 });
  });

  it('never rolls into the following month', () => {
    // 31 January + 1 month is 3 March if you let the day overflow.
    const r = rule({ dayOfMonth: 31 });
    let at = new Date('2026-01-01T00:00:00Z');
    for (let i = 0; i < 24; i++) {
      at = nextRun(r, window(), at)!;
      const w = localOf(r, at);
      expect(w.day, `${w.year}-${w.month}-${w.day}`).toBe(
        Math.min(31, daysInMonth(w.year, w.month)),
      );
    }
  });

  it('handles the 29th, 30th and 31st consistently', () => {
    for (const dayOfMonth of [29, 30, 31]) {
      const r = rule({ dayOfMonth });
      const feb = nextRun(r, window(), new Date('2026-02-01T00:00:00Z'))!;
      expect(localOf(r, feb).day).toBe(Math.min(dayOfMonth, 28));
    }
  });
});

describe('Timezones', () => {
  it('fires at the stated local time, not the equivalent UTC one', () => {
    const r = rule({ timezone: 'Asia/Karachi', hour: 9, dayOfMonth: 1 });
    const next = nextRun(r, window(), new Date('2026-01-15T00:00:00Z'))!;
    expect(localOf(r, next).hour).toBe(9);
    // Karachi is UTC+5 year-round, so 09:00 local is 04:00Z.
    expect(next.toISOString()).toContain('T04:00');
  });

  it('keeps the local hour across a daylight-saving change', () => {
    // London: GMT in January, BST in July. A user who asks for 09:00 means
    // 09:00 in both — storing a fixed UTC instant would drift by an hour.
    const r = rule({ freq: 'monthly', timezone: 'Europe/London', hour: 9, dayOfMonth: 15 });
    const w = window({ startAt: new Date('2026-01-01T00:00:00Z') });

    const january = nextRun(r, w, new Date('2026-01-01T00:00:00Z'))!;
    const july = nextRun(r, w, new Date('2026-07-01T00:00:00Z'))!;

    expect(localOf(r, january).hour).toBe(9);
    expect(localOf(r, july).hour).toBe(9);
    // The same wall clock, an hour apart in UTC — which is the point.
    expect(january.toISOString()).toContain('T09:00');
    expect(july.toISOString()).toContain('T08:00');
  });

  it('does not skip a payment scheduled inside a spring-forward gap', () => {
    // London clocks go 01:00 → 02:00 on 29 March 2026, so 01:30 does not exist.
    const r = rule({ freq: 'daily', timezone: 'Europe/London', hour: 1, minute: 30 });
    const next = nextRun(
      r,
      window({ startAt: new Date('2026-03-28T00:00:00Z') }),
      new Date('2026-03-28T12:00:00Z'),
    )!;
    // Whatever the local rendering, an instant exists and it is on the right
    // day. A schedule that returned null here would silently miss a payment.
    expect(next).toBeInstanceOf(Date);
    expect(Number.isNaN(next.getTime())).toBe(false);
    expect(next.toISOString().slice(0, 10)).toBe('2026-03-29');
  });

  it('picks the earlier instant when a local time happens twice', () => {
    // London clocks go 02:00 → 01:00 on 25 October 2026; 01:30 occurs twice.
    const r = rule({ freq: 'daily', timezone: 'Europe/London', hour: 1, minute: 30 });
    const next = nextRun(
      r,
      window({ startAt: new Date('2026-10-24T00:00:00Z') }),
      new Date('2026-10-24T12:00:00Z'),
    )!;
    // The earlier of the two is what a person means by "1:30am".
    expect(next.toISOString()).toBe('2026-10-25T00:30:00.000Z');
  });

  it('refuses an unknown timezone rather than defaulting to UTC', () => {
    // Silently using UTC would make every run an unpredictable number of hours
    // off, and nothing would look broken.
    expect(() => nextRun(rule({ timezone: 'Mars/Olympus' }), window(), new Date())).toThrow(
      /Unknown timezone/i,
    );
  });

  it('round-trips a wall clock through an instant', () => {
    for (const zone of ['UTC', 'Asia/Karachi', 'Europe/London', 'America/New_York', 'Asia/Kolkata']) {
      const wall = { year: 2026, month: 6, day: 15, hour: 14, minute: 30 };
      const instant = instantFromWallClock(zone, wall);
      expect(wallClockIn(zone, instant), zone).toMatchObject(wall);
    }
  });

  it('handles a half-hour offset zone', () => {
    // Kolkata is UTC+5:30 — a zone that catches implementations assuming whole
    // hours.
    const r = rule({ freq: 'daily', timezone: 'Asia/Kolkata', hour: 9, minute: 0 });
    const next = nextRun(r, window(), new Date('2026-01-15T00:00:00Z'))!;
    expect(localOf(r, next)).toMatchObject({ hour: 9, minute: 0 });
    expect(next.toISOString()).toContain('T03:30');
  });
});

describe('Frequencies', () => {
  it('advances daily', () => {
    const r = rule({ freq: 'daily' });
    const first = nextRun(r, window(), new Date('2026-01-10T00:00:00Z'))!;
    const second = nextRun(r, window(), first)!;
    expect(second.getTime() - first.getTime()).toBe(24 * 3600_000);
  });

  it('honours an interval — every three days', () => {
    const r = rule({ freq: 'daily', interval: 3 });
    const first = nextRun(r, window(), new Date('2026-01-10T00:00:00Z'))!;
    const second = nextRun(r, window(), first)!;
    expect(second.getTime() - first.getTime()).toBe(3 * 24 * 3600_000);
  });

  it('lands on the requested weekday', () => {
    const r = rule({ freq: 'weekly', weekday: 1 }); // Monday
    let at = new Date('2026-01-07T00:00:00Z'); // a Wednesday
    for (let i = 0; i < 5; i++) {
      at = nextRun(r, window(), at)!;
      const w = localOf(r, at);
      expect(new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay()).toBe(1);
    }
  });

  it('steps fortnightly when asked', () => {
    const r = rule({ freq: 'weekly', weekday: 1, interval: 2 });
    const first = nextRun(r, window(), new Date('2026-01-07T00:00:00Z'))!;
    const second = nextRun(r, window(), first)!;
    expect(second.getTime() - first.getTime()).toBe(14 * 24 * 3600_000);
  });

  it('runs yearly on the stated day and month', () => {
    const r = rule({ freq: 'yearly', month: 4, dayOfMonth: 15 });
    const next = nextRun(r, window(), new Date('2026-01-01T00:00:00Z'))!;
    expect(localOf(r, next)).toMatchObject({ year: 2026, month: 4, day: 15 });
    const after = nextRun(r, window(), next)!;
    expect(localOf(r, after)).toMatchObject({ year: 2027, month: 4, day: 15 });
  });

  it('runs a future-dated payment exactly once', () => {
    const r = rule({ freq: 'once' });
    const w = window({ startAt: new Date('2026-03-01T00:00:00Z') });
    const first = nextRun(r, w, new Date('2026-01-01T00:00:00Z'));
    expect(first).not.toBeNull();
    // Having run once, there is no next.
    expect(nextRun(r, { ...w, occurrencesSoFar: 1 }, new Date('2026-01-01T00:00:00Z'))).toBeNull();
  });

  it('runs a one-off at the instant asked for, not at the daily hour', () => {
    // `hour`/`minute` describe when in the day a *repeating* rule fires. A
    // one-off names an instant. Applying the 09:00 default to it would move a
    // payment the user asked to make at 15:30 — and if 09:00 that day had
    // already passed, would put it in the past and make the schedule look
    // impossible.
    const r = rule({ freq: 'once', hour: 9, minute: 0 });
    const startAt = new Date('2026-03-01T15:30:00Z');
    const first = nextRun(r, window({ startAt }), new Date('2026-01-01T00:00:00Z'));
    expect(first?.toISOString()).toBe(startAt.toISOString());
  });

  it('describes a one-off without inventing a time', () => {
    expect(describeRule(rule({ freq: 'once' }))).toBe('Once');
  });
});

describe('Windows and limits', () => {
  it('never runs before the schedule starts', () => {
    const r = rule({ freq: 'daily' });
    const w = window({ startAt: new Date('2026-06-01T00:00:00Z') });
    const next = nextRun(r, w, new Date('2026-01-01T00:00:00Z'))!;
    expect(next.getTime()).toBeGreaterThanOrEqual(w.startAt.getTime());
  });

  it('stops at the end date', () => {
    const r = rule({ freq: 'daily' });
    const w = window({
      startAt: new Date('2026-01-01T00:00:00Z'),
      endAt: new Date('2026-01-05T00:00:00Z'),
    });
    expect(nextRun(r, w, new Date('2026-01-06T00:00:00Z'))).toBeNull();
  });

  it('stops after the maximum number of occurrences', () => {
    const r = rule({ freq: 'daily' });
    const w = window({ maxOccurrences: 3, occurrencesSoFar: 3 });
    expect(nextRun(r, w, new Date('2026-01-01T00:00:00Z'))).toBeNull();
    expect(nextRun(r, { ...w, occurrencesSoFar: 2 }, new Date('2026-01-01T00:00:00Z'))).not.toBeNull();
  });

  it('is strictly forward — computing from the run that just fired never repeats it', () => {
    // Exactly-once does not rest on this, but a function that can return the
    // same answer twice makes every layer above it harder to reason about.
    const r = rule({ freq: 'daily' });
    const at = nextRun(r, window(), new Date('2026-01-10T00:00:00Z'))!;
    expect(nextRun(r, window(), at)!.getTime()).toBeGreaterThan(at.getTime());
  });
});

describe('Validation', () => {
  it('rejects a rule that is missing what its frequency needs', () => {
    expect(() => nextRun(rule({ freq: 'weekly', weekday: undefined }), window(), new Date())).toThrow(
      /weekday/i,
    );
    expect(() =>
      nextRun(rule({ freq: 'monthly', dayOfMonth: undefined }), window(), new Date()),
    ).toThrow(/day of month/i);
    expect(() =>
      nextRun(rule({ freq: 'yearly', dayOfMonth: 1, month: undefined }), window(), new Date()),
    ).toThrow(/month/i);
  });

  it('rejects out-of-range values', () => {
    expect(() => nextRun(rule({ hour: 24 }), window(), new Date())).toThrow(/Hour/i);
    expect(() => nextRun(rule({ minute: 60 }), window(), new Date())).toThrow(/Minute/i);
    expect(() => nextRun(rule({ interval: 0 }), window(), new Date())).toThrow(/Interval/i);
    expect(() => nextRun(rule({ dayOfMonth: 32 }), window(), new Date())).toThrow(/day of month/i);
  });
});

describe('Occurrence keys', () => {
  it('are stable to the minute', () => {
    const a = occurrenceKey(new Date('2026-01-01T09:00:00.123Z'));
    const b = occurrenceKey(new Date('2026-01-01T09:00:00.987Z'));
    // A recomputation differing by milliseconds must not mint a second key for
    // the same run — that is the whole exactly-once guarantee.
    expect(a).toBe(b);
  });

  it('differ between runs', () => {
    const r = rule({ freq: 'daily' });
    const first = nextRun(r, window(), new Date('2026-01-10T00:00:00Z'))!;
    const second = nextRun(r, window(), first)!;
    expect(occurrenceKey(first)).not.toBe(occurrenceKey(second));
  });
});

describe('Human summaries', () => {
  it('reads the way a person would say it', () => {
    expect(describeRule(rule({ freq: 'monthly', dayOfMonth: 31 }))).toBe(
      'Monthly on the 31st at 09:00',
    );
    expect(describeRule(rule({ freq: 'weekly', weekday: 1 }))).toBe('Weekly on Monday at 09:00');
    expect(describeRule(rule({ freq: 'daily', interval: 3 }))).toBe('Every 3 days at 09:00');
    expect(describeRule(rule({ freq: 'yearly', month: 4, dayOfMonth: 2 }))).toBe(
      'Yearly on 2nd April at 09:00',
    );
  });

  it('gets the awkward ordinals right', () => {
    for (const [day, text] of [[1, '1st'], [2, '2nd'], [3, '3rd'], [11, '11th'], [12, '12th'], [13, '13th'], [21, '21st'], [22, '22nd'], [23, '23rd']] as const) {
      expect(describeRule(rule({ freq: 'monthly', dayOfMonth: day }))).toContain(text);
    }
  });
});
