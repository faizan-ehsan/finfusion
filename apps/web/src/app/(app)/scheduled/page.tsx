'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { CalendarClock, Pause, Play, Plus, X } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import {
  Amount,
  EmptyState,
  ErrorState,
  RowSkeleton,
  StatusPill,
  formatDateTime,
  useStatusLabel,
} from '@/components/pay/shared';
import { ScheduleCalendar } from '@/components/pay/schedule-calendar';
import { useScheduleWords } from '@/components/pay/schedule-form';
import { useT } from '@/lib/i18n';
import { payments, type Schedule } from '@/lib/payments';
import { pk, useSchedules, usePaymentAction } from '@/lib/use-payments';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';

/**
 * `/scheduled` — standing instructions (web screen 33).
 *
 * ## Next run is the headline, not the status
 *
 * "Active" tells you almost nothing; "next 1 Sep" is the thing someone opens this
 * screen to check. A paused schedule says so instead, because the absence of a
 * next run is exactly what makes pausing consequential.
 */
export default function ScheduledPage() {
  const t = useT();
  const words = useScheduleWords();
  const statusLabel = useStatusLabel();
  const [items, setItems] = useState<Schedule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const { schedules, error: queryError } = useSchedules();
  const { run } = usePaymentAction();

  useEffect(() => {
    if (schedules) setItems(schedules);
    if (queryError) setError(queryError);
  }, [schedules, queryError]);

  const load = useCallback(() => undefined, []);

  const act = async (id: string, next: 'paused' | 'active' | 'cancel') => {
    setBusy(id);
    setError(null);
    try {
      await run(
        () =>
          next === 'cancel'
            ? payments.cancelSchedule(id)
            : payments.updateSchedule(id, { status: next }),
        [pk.schedules],
      );
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('p.sc.failed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('p.sc.title')} />

      <Link href="/scheduled/new">
        <Button block className="mb-4">
          <Plus className="h-4 w-4" aria-hidden /> {t('p.sc.new')}
        </Button>
      </Link>

      {/* Screen 33 asks for a list *and* a calendar view. The list answers "what
          is scheduled"; the calendar answers "when do these land relative to
          each other", which no list makes visible. Only shown once there is
          something to plot — an empty month grid is decoration. */}
      {items && items.some((s) => s.status === 'active') && (
        <div className="mb-6">
          <ScheduleCalendar schedules={items} />
        </div>
      )}

      {error && <ErrorState message={error} onRetry={load} />}
      {items === null && <RowSkeleton rows={3} />}

      {items?.length === 0 && (
        <EmptyState
          icon={CalendarClock}
          title={t('p.sc.none')}
          body={t('p.sc.noneBody')}
          action={
            <Link href="/scheduled/new">
              <Button>{t('p.sc.create')}</Button>
            </Link>
          }
        />
      )}

      {items && items.length > 0 && (
        <ul className="space-y-3">
          {items.map((s) => {
            const live = s.status === 'active';
            const finished = s.status === 'cancelled' || s.status === 'completed';
            const who = s.recipient.displayName ?? s.recipient.handle;
            const rule = s.rule ? words.describeRule(s.rule, s.startAt) : s.summary;
            return (
              <li
                key={s.id}
                className={cn(
                  'rounded-xl border border-border p-4 transition-opacity',
                  finished && 'opacity-60',
                )}
              >
                <div className="flex items-start gap-3">
                  <span
                    className={cn(
                      'grid h-10 w-10 shrink-0 place-items-center rounded-full',
                      live ? 'bg-primary/12 text-primary' : 'bg-surface-2 text-muted',
                    )}
                  >
                    <CalendarClock className="h-5 w-5" aria-hidden />
                  </span>

                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">
                      {s.name ?? t('p.sc.toName', { name: who })}
                    </p>
                    <p className="truncate text-sm text-muted">
                      {t('p.sc.line', { rule, name: who })}
                    </p>
                    <p className="mt-1 text-sm">
                      {live && s.nextRunAt ? (
                        <span className="font-medium">{t('p.sc.next', { when: formatDateTime(s.nextRunAt) })}</span>
                      ) : s.status === 'paused' ? (
                        <span className="text-warning">{t('p.sc.paused')}</span>
                      ) : (
                        <span className="text-muted">{statusLabel(s.status)}</span>
                      )}
                    </p>
                    {s.occurrences > 0 && (
                      <p className="text-xs text-muted">
                        {s.maxOccurrences
                          ? t('p.sc.sentOf', { count: s.occurrences, max: s.maxOccurrences })
                          : t('p.sc.sent', { count: s.occurrences })}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-2">
                    <Amount value={s.amount} asset={s.asset} size="sm" />
                    <StatusPill status={s.status} />
                  </div>
                </div>

                {!finished && (
                  <div className="mt-3 flex gap-2 border-t border-border pt-3">
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy === s.id}
                      onClick={() => void act(s.id, live ? 'paused' : 'active')}
                    >
                      {live ? (
                        <>
                          <Pause className="h-3.5 w-3.5" aria-hidden /> {t('p.sc.pause')}
                        </>
                      ) : (
                        <>
                          <Play className="h-3.5 w-3.5" aria-hidden /> {t('p.sc.resume')}
                        </>
                      )}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-danger"
                      loading={busy === s.id}
                      onClick={() => void act(s.id, 'cancel')}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden /> {t('p.sc.cancel')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {items && items.some((s) => s.status === 'paused') && (
        <p className="mt-4 text-center text-xs text-muted">
          {t('p.sc.resumeNote')}
        </p>
      )}
    </div>
  );
}
