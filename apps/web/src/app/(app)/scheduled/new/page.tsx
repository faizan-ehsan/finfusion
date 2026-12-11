'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { StepUpDialog } from '@/components/step-up-dialog';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { RecipientPicker } from '@/components/pay/recipient-picker';
import {
  ScheduleForm,
  useScheduleWords,
  type ScheduleShape,
} from '@/components/pay/schedule-form';
import { ErrorState } from '@/components/pay/shared';
import { payments, newIdempotencyKey, type ResolvedRecipient } from '@/lib/payments';
import { ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';

/**
 * `/scheduled/new` — set up a standing instruction (web screen 34).
 *
 * ## The month-end warning is the point of this form
 *
 * Choosing the 29th, 30th or 31st means some months are shorter than the day
 * picked. The backend clamps to the last day rather than skipping — cron would
 * skip, and for rent that is a silently missed payment four times a year. The
 * form says so *before* the schedule is created, because discovering it in
 * February is discovering it too late.
 */
export default function NewSchedulePage() {
  const t = useT();
  const words = useScheduleWords();
  const router = useRouter();

  const [recipient, setRecipient] = useState<ResolvedRecipient | null>(null);
  const [handle, setHandle] = useState('');
  const [amount, setAmount] = useState('');
  const [asset] = useState('USD');
  const [rule, setRule] = useState<ScheduleShape>({
    freq: 'monthly',
    dayOfMonth: 1,
    weekday: 1,
    hour: 9,
    startAt: '',
    maxOccurrences: '',
    name: '',
  });
  const { freq, dayOfMonth, weekday, hour, startAt, maxOccurrences, name } = rule;
  const patch = (p: Partial<ScheduleShape>) => setRule((prev) => ({ ...prev, ...p }));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stepUpNeeded, setStepUpNeeded] = useState(false);

  const summary = useMemo(() => words.describeShape(rule), [words, rule]);

  const valid =
    recipient !== null &&
    /^\d+(\.\d{1,2})?$/.test(amount) &&
    Number(amount) > 0 &&
    (freq !== 'once' || Boolean(startAt));

  const submit = async () => {
    if (!recipient) return;
    setBusy(true);
    setError(null);
    setStepUpNeeded(false);
    try {
      const created = await payments.createSchedule(
        {
          to: handle,
          asset,
          amount,
          freq,
          hour,
          minute: 0,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(freq === 'weekly' ? { weekday } : {}),
          ...(freq === 'monthly' || freq === 'yearly' ? { dayOfMonth } : {}),
          ...(startAt ? { startAt: new Date(startAt).toISOString() } : {}),
          ...(maxOccurrences ? { maxOccurrences: Number(maxOccurrences) } : {}),
          ...(name ? { name } : {}),
        },
        newIdempotencyKey('sched'),
      );
      router.push(`/scheduled?created=${created.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'step_up_required') {
        setStepUpNeeded(true);
      } else {
        setError(e instanceof ApiError ? e.message : t('p.sn.failed'));
      }
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.sc.new')} back="/scheduled" />

      <div className="space-y-6">
        {!recipient ? (
          <RecipientPicker
            onPick={(r, h) => {
              setRecipient(r);
              setHandle(h);
            }}
          />
        ) : (
          <>
            <div className="flex items-center gap-3 rounded-lg border border-border bg-surface p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{recipient.displayName}</p>
                <p className="truncate text-sm text-muted">{handle}</p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setRecipient(null)}>
                {t('p.sn.change')}
              </Button>
            </div>

            <div>
              <label htmlFor="s-amount" className="mb-2 block text-sm font-medium">
                {t('p.sn.amount')}
              </label>
              <div className="relative">
                <input
                  id="s-amount"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                  placeholder="0.00"
                  dir="ltr"
                  className="h-14 w-full rounded-xl border border-border bg-bg px-4 pe-20 text-center font-display text-2xl font-bold tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                />
                <span className="pointer-events-none absolute end-5 top-1/2 -translate-y-1/2 font-semibold text-muted">
                  {asset}
                </span>
              </div>
            </div>

            <ScheduleForm
              value={rule}
              onChange={patch}
              timezone={Intl.DateTimeFormat().resolvedOptions().timeZone}
            />

            <div className="rounded-lg border border-border bg-surface p-4" aria-live="polite">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted">{t('p.sn.summary')}</p>
              <p className="mt-1 font-medium">
                {t('p.sn.line', { amount: amount || '0.00', asset, name: recipient.displayName })}
              </p>
              <p className="text-sm text-muted">{summary}</p>
            </div>

            {stepUpNeeded && (
              // Explaining *why* it is asked now rather than later is the
              // difference between a sensible rule and an annoying one.
              <StepUpDialog
                reason={t('p.sn.stepUp')}
                onVerified={() => setStepUpNeeded(false)}
                onCancel={() => setStepUpNeeded(false)}
              />
            )}

            {error && <ErrorState message={error} />}

            <Button block size="lg" disabled={!valid} loading={busy} onClick={() => void submit()}>
              {t('p.sn.submit')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
