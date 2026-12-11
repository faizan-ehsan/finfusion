'use client';

import { useMemo } from 'react';
import { cn } from '@/lib/cn';
import { useDirection } from '@/lib/direction';
import { useT, type MessageKey } from '@/lib/i18n';
import type { ScheduleRule } from '@/lib/payments';

export type Freq = 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';

const FREQS: Freq[] = ['once', 'daily', 'weekly', 'monthly', 'yearly'];

export interface ScheduleShape {
  freq: Freq;
  dayOfMonth: number;
  weekday: number;
  hour: number;
  startAt: string;
  maxOccurrences: string;
  name: string;
}

/**
 * A schedule's rule in the reader's language — the form's preview and the
 * list's caption, from one place.
 *
 * Weekday and month names come from `Intl` rather than a table: the browser
 * already knows them in Urdu, and a hand-kept list is one more thing to drift.
 * Urdu keeps Western digits (`nu-latn`), as every statement here prints them.
 * The list used to print the server's English sentence verbatim inside Urdu
 * pages; the server now sends the rule as well, and this phrases it.
 */
export function useScheduleWords() {
  const t = useT();
  const { locale } = useDirection();
  return useMemo(() => {
    const tag = locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
    // 2023-01-01 was a Sunday, so day `i` of that week is weekday `i`.
    const weekdayF = new Intl.DateTimeFormat(tag, { weekday: 'long', timeZone: 'UTC' });
    const monthF = new Intl.DateTimeFormat(tag, { month: 'long', timeZone: 'UTC' });
    const whenF = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const weekday = (i: number) => weekdayF.format(new Date(Date.UTC(2023, 0, 1 + i)));
    const month = (m: number) => monthF.format(new Date(Date.UTC(2023, m - 1, 1)));
    /** "1st" in English; Urdu says "1 تاریخ", and the sentence carries the word. */
    const day = (n: number) => (locale === 'ur' ? String(n) : ordinal(n));
    const clock = (h: number, m = 0) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

    const describeRule = (r: ScheduleRule, startAt?: string | null): string => {
      const time = clock(r.hour, r.minute);
      const n = r.interval;
      switch (r.freq) {
        case 'once':
          return startAt && !Number.isNaN(new Date(startAt).getTime())
            ? t('p.sf.d.onceAt', { when: whenF.format(new Date(startAt)) })
            : t('p.sf.d.once');
        case 'daily':
          return n > 1 ? t('p.sf.d.dailyN', { n, time }) : t('p.sf.d.daily', { time });
        case 'weekly': {
          const d = weekday(r.weekday ?? 0);
          return n > 1 ? t('p.sf.d.weeklyN', { n, day: d, time }) : t('p.sf.d.weekly', { day: d, time });
        }
        case 'monthly': {
          const d = day(r.dayOfMonth ?? 1);
          return n > 1 ? t('p.sf.d.monthlyN', { n, day: d, time }) : t('p.sf.d.monthly', { day: d, time });
        }
        case 'yearly':
          return r.month
            ? t('p.sf.d.yearly', { day: day(r.dayOfMonth ?? 1), month: month(r.month), time })
            : t('p.sf.d.yearlyDay', { day: day(r.dayOfMonth ?? 1), time });
      }
    };

    return {
      weekday,
      day,
      freqLabel: (f: Freq) => t(`p.sf.freq.${f}` as MessageKey),
      describeRule,
      /** The form's draft, which has no interval or minute yet. */
      describeShape: (v: ScheduleShape) =>
        describeRule(
          { freq: v.freq, interval: 1, hour: v.hour, minute: 0, timezone: '', weekday: v.weekday, dayOfMonth: v.dayOfMonth },
          v.startAt || null,
        ),
    };
  }, [t, locale]);
}

/**
 * `ScheduleForm` (M03 §3) — the recurrence rule, as a form.
 *
 * ## The month-end note is the reason this is a component and not three inputs
 *
 * Choosing the 29th, 30th or 31st means some months are shorter than the day
 * picked. The backend clamps to the last day rather than skipping — cron skips,
 * and for rent that is a silently missed payment four times a year. Saying so
 * *here*, before the schedule exists, is the whole point: discovering it in
 * February is discovering it too late, and no amount of documentation reaches
 * someone who has already set it up.
 */
export function ScheduleForm({
  value,
  onChange,
  timezone,
}: {
  value: ScheduleShape;
  onChange: (patch: Partial<ScheduleShape>) => void;
  timezone: string;
}) {
  const t = useT();
  const words = useScheduleWords();
  const { freq, dayOfMonth, weekday, hour, startAt, maxOccurrences, name } = value;
  const clampWarning = (freq === 'monthly' || freq === 'yearly') && dayOfMonth > 28;

  return (
    <div className="space-y-6">
      <fieldset>
        <legend className="mb-2 text-sm font-medium">{t('p.sf.howOften')}</legend>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
          {FREQS.map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => onChange({ freq: f })}
              aria-pressed={freq === f}
              className={cn(
                'rounded-lg border px-3 py-2 text-sm font-medium transition-all',
                freq === f
                  ? 'border-primary bg-primary/8 text-primary'
                  : 'border-border hover:bg-surface-2',
              )}
            >
              {words.freqLabel(f)}
            </button>
          ))}
        </div>
      </fieldset>

      {freq === 'weekly' && (
        <div>
          <label htmlFor="weekday" className="mb-2 block text-sm font-medium">
            {t('p.sf.whichDay')}
          </label>
          <select
            id="weekday"
            value={weekday}
            onChange={(e) => onChange({ weekday: Number(e.target.value) })}
            className="h-12 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary"
          >
            {[0, 1, 2, 3, 4, 5, 6].map((i) => (
              <option key={i} value={i}>
                {words.weekday(i)}
              </option>
            ))}
          </select>
        </div>
      )}

      {(freq === 'monthly' || freq === 'yearly') && (
        <div>
          <label htmlFor="dom" className="mb-2 block text-sm font-medium">
            {t('p.sf.dom')}
          </label>
          <input
            id="dom"
            type="number"
            min={1}
            max={31}
            value={dayOfMonth}
            onChange={(e) =>
              onChange({ dayOfMonth: Math.min(31, Math.max(1, Number(e.target.value))) })
            }
            className="h-12 w-full rounded-md border border-border bg-bg px-4 tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            dir="ltr"
          />
          {clampWarning && (
            <p className="mt-2 rounded-md bg-info/10 p-3 text-sm text-info" aria-live="polite">
              {t('p.sf.clamp', { day: words.day(dayOfMonth) })}
            </p>
          )}
        </div>
      )}

      {freq !== 'once' && (
        <div>
          <label htmlFor="hour" className="mb-2 block text-sm font-medium">
            {t('p.sf.time')}
          </label>
          <select
            id="hour"
            value={hour}
            onChange={(e) => onChange({ hour: Number(e.target.value) })}
            className="h-12 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary"
          >
            {Array.from({ length: 24 }, (_, h) => (
              <option key={h} value={h}>
                {String(h).padStart(2, '0')}:00
              </option>
            ))}
          </select>
          <p className="mt-1.5 text-xs text-muted">{t('p.sf.tz', { tz: timezone })}</p>
        </div>
      )}

      <div>
        <label htmlFor="start" className="mb-2 block text-sm font-medium">
          {freq === 'once' ? t('p.sf.when') : t('p.sf.start')}{' '}
          {freq !== 'once' && <span className="font-normal text-muted">{t('p.sf.optional')}</span>}
        </label>
        <input
          id="start"
          type="datetime-local"
          value={startAt}
          onChange={(e) => onChange({ startAt: e.target.value })}
          className="h-12 w-full rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
        />
        {freq === 'once' && <p className="mt-1.5 text-xs text-muted">{t('p.sf.onceHint')}</p>}
      </div>

      {freq !== 'once' && (
        <div>
          <label htmlFor="max" className="mb-2 block text-sm font-medium">
            {t('p.sf.stopAfter')} <span className="font-normal text-muted">{t('p.sf.optional')}</span>
          </label>
          <input
            id="max"
            type="number"
            min={1}
            value={maxOccurrences}
            onChange={(e) => onChange({ maxOccurrences: e.target.value })}
            placeholder={t('p.sf.stopPh')}
            className="h-12 w-full rounded-md border border-border bg-bg px-4 tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
          />
        </div>
      )}

      <div>
        <label htmlFor="s-name" className="mb-2 block text-sm font-medium">
          {t('p.sf.name')} <span className="font-normal text-muted">{t('p.sf.optional')}</span>
        </label>
        <input
          id="s-name"
          value={name}
          maxLength={60}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder={t('p.sf.namePh')}
          className="h-12 w-full rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
        />
        <p className="mt-1.5 text-xs text-muted">{t('p.sf.nameHint')}</p>
      </div>
    </div>
  );
}

export function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}
