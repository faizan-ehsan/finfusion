'use client';

import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/cn';
import type { Schedule } from '@/lib/payments';
import { useDirection } from '@/lib/direction';
import { useT } from '@/lib/i18n';

/**
 * `Calendar` (screen 33) — a month at a glance, with the days money leaves.
 *
 * ## Why a month grid rather than a sorted list
 *
 * The list already answers "what is scheduled". The question a calendar answers
 * is different and is the reason the screen list names both: *when do these land
 * relative to each other*. Three standing orders on the 1st is a very different
 * month from three spread across it, and no list makes that visible.
 *
 * ## Only the next run is certain
 *
 * The API returns `nextRunAt`, not a schedule of every future occurrence, and
 * this deliberately does not invent the rest. A monthly schedule is projected
 * forward on its day-of-month, but the projection is drawn faintly and labelled
 * "expected" — because the authoritative answer lives in the scheduler, which
 * clamps short months and skips paused schedules, and a calendar that quietly
 * disagreed with it would be worse than one that admits what it knows.
 */
export function ScheduleCalendar({ schedules }: { schedules: Schedule[] }) {
  const t = useT();
  const { locale } = useDirection();
  const tag = locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
  const today = new Date();
  const [cursor, setCursor] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));

  const { cells, byDay, monthLabel } = useMemo(() => {
    const year = cursor.getFullYear();
    const month = cursor.getMonth();
    const first = new Date(year, month, 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    // Monday-first, which is the working week these are paid in.
    const lead = (first.getDay() + 6) % 7;

    const map = new Map<number, Array<{ schedule: Schedule; certain: boolean }>>();
    const add = (day: number, schedule: Schedule, certain: boolean) => {
      const list = map.get(day) ?? [];
      // A schedule appears once per day however many ways it could have matched.
      if (!list.some((e) => e.schedule.id === schedule.id)) list.push({ schedule, certain });
      map.set(day, list);
    };

    for (const s of schedules) {
      if (s.status !== 'active') continue;

      if (s.nextRunAt) {
        const next = new Date(s.nextRunAt);
        if (next.getFullYear() === year && next.getMonth() === month) {
          add(next.getDate(), s, true);
        }
      }

      // Projection, for months the next run does not fall in. Monthly, every
      // month, only — a rule the view now carries (`rule`); older services
      // only send the English summary, so that stays the fallback test.
      const monthly = s.rule
        ? s.rule.freq === 'monthly' && s.rule.interval === 1
        : (s.summary?.toLowerCase() ?? '').startsWith('monthly');
      if (monthly && s.nextRunAt) {
        const anchor = new Date(s.nextRunAt);
        const monthsAhead = (year - anchor.getFullYear()) * 12 + (month - anchor.getMonth());
        if (monthsAhead > 0) {
          add(Math.min(anchor.getDate(), daysInMonth), s, false);
        }
      }
    }

    return {
      cells: [
        ...Array.from({ length: lead }, () => null),
        ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
      ],
      byDay: map,
      monthLabel: first.toLocaleDateString(tag, { month: 'long', year: 'numeric' }),
    };
  }, [cursor, schedules, tag]);

  // Monday-first headings in the page's language: 2023-01-02 was a Monday.
  const weekdays = useMemo(() => {
    const long = new Intl.DateTimeFormat(tag, { weekday: 'long', timeZone: 'UTC' });
    const narrow = new Intl.DateTimeFormat(tag, { weekday: 'narrow', timeZone: 'UTC' });
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(Date.UTC(2023, 0, 2 + i));
      return { long: long.format(d), short: narrow.format(d) };
    });
  }, [tag]);

  const isToday = (day: number) =>
    today.getFullYear() === cursor.getFullYear() &&
    today.getMonth() === cursor.getMonth() &&
    today.getDate() === day;

  const shift = (months: number) =>
    setCursor((c) => new Date(c.getFullYear(), c.getMonth() + months, 1));

  return (
    <section className="rounded-xl border border-border bg-surface p-4" aria-label={t('p.cal.aria')}>
      <div className="mb-3 flex items-center justify-between">
        <button
          onClick={() => shift(-1)}
          aria-label={t('p.cal.prev')}
          className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {/* Logical, not left/right: in RTL the previous month is to the right. */}
          <ChevronLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
        </button>
        <p className="font-display text-sm font-semibold" aria-live="polite">
          {monthLabel}
        </p>
        <button
          onClick={() => shift(1)}
          aria-label={t('p.cal.next')}
          className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <ChevronRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-1 text-center">
        {weekdays.map((d) => (
          <div key={d.long} className="pb-1 text-[0.65rem] font-semibold uppercase tracking-wider text-muted">
            <span aria-hidden>{d.short}</span>
            <span className="sr-only">{d.long}</span>
          </div>
        ))}

        {cells.map((day, i) => {
          if (day === null) return <div key={`pad-${i}`} />;
          const runs = byDay.get(day) ?? [];
          const certain = runs.some((r) => r.certain);
          const label =
            runs.length === 0
              ? undefined
              : `${day}: ${runs
                  .map((r) =>
                    t(r.certain ? 'p.cal.run' : 'p.cal.expected', {
                      amount: r.schedule.amount,
                      asset: r.schedule.asset,
                    }),
                  )
                  .join(', ')}`;

          return (
            <div
              key={day}
              title={label}
              aria-label={label}
              className={cn(
                'relative grid aspect-square place-items-center rounded-md text-sm tabular-nums transition-colors',
                isToday(day) && 'font-bold text-primary ring-1 ring-primary/40',
                runs.length > 0 && (certain ? 'bg-primary/12' : 'bg-surface-2'),
              )}
            >
              {day}
              {runs.length > 0 && (
                <span
                  className={cn(
                    'absolute bottom-1 h-1 w-1 rounded-full',
                    certain ? 'bg-primary' : 'bg-muted',
                  )}
                  aria-hidden
                />
              )}
            </div>
          );
        })}
      </div>

      <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        <span className="flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden /> {t('p.cal.nextRun')}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-muted" aria-hidden /> {t('p.cal.after')}
        </span>
      </p>
    </section>
  );
}
