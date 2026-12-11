/**
 * Clock arithmetic for quiet hours and the digest, kept apart from the service
 * so it can be tested without a database (Phase 0–7 audit).
 */

/** Minutes after local midnight, and the local hour, at `now` in `timeZone`. */
export function localClock(now: Date, timeZone: string): { minutes: number; hour: number; date: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '0';
  const hour = Number(get('hour'));
  return { minutes: hour * 60 + Number(get('minute')), hour, date: `${get('year')}-${get('month')}-${get('day')}` };
}

/** A time zone this runtime understands; anything else falls back to Pakistan time. */
export function safeTimeZone(tz: string | undefined): string {
  if (!tz) return 'Asia/Karachi';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return tz;
  } catch {
    return 'Asia/Karachi';
  }
}

/**
 * Whether `now` falls in the quiet window. A window may cross midnight
 * (22:00–07:00, the default); a window whose start equals its end is empty.
 */
export function isQuiet(
  s: { quietEnabled: boolean; quietStart: number; quietEnd: number; timeZone: string },
  now: Date,
): boolean {
  if (!s.quietEnabled || s.quietStart === s.quietEnd) return false;
  const { minutes } = localClock(now, safeTimeZone(s.timeZone));
  return s.quietStart < s.quietEnd
    ? minutes >= s.quietStart && minutes < s.quietEnd
    : minutes >= s.quietStart || minutes < s.quietEnd;
}

/** Categories quiet hours never hold back: a 3 a.m. sign-in is the alert a person must hear. */
export const ALWAYS_DELIVER = new Set(['security']);

/** `HH:MM` ⇄ minutes after midnight, for the API. */
export function toHhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}
export function fromHhmm(value: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!m) throw new Error(`not a time: ${value}`);
  return Number(m[1]) * 60 + Number(m[2]);
}
