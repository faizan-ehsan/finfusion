'use client';

import { useState } from 'react';
import { AlertTriangle, RefreshCw, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { StepUpDialog } from '@/components/step-up-dialog';
import { EmptyState, ErrorState, RowSkeleton, formatDateTime } from '@/components/pay/shared';
import {
  useAutopayRules,
  useBillers,
  useCreateAutopay,
  useDeleteAutopay,
  useUpdateAutopay,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * `/bills/autopay` — standing instructions to pay bills automatically (screen 38).
 *
 * ## The cap is the whole safety story, so it is the loudest field
 *
 * Auto-pay's failure mode is not "it forgot" — it is "it paid a 400,000 rupee
 * bill that should have been 4,000". The cap is server-enforced (the doc's
 * "server-enforced limits"), and this screen states that in the interface rather
 * than only in a tooltip, because a user who does not believe the cap is real
 * will not set a meaningful one.
 *
 * ## A paused rule explains itself
 *
 * The service pauses a rule when it hits its cap or fails repeatedly, and stores
 * `pauseReason`. Showing "Paused" without it produces a support ticket every
 * time; showing the reason turns most of those into a user raising their own
 * cap. Paused renders in warning colour, not danger — it is the safeguard
 * working, not a fault.
 */
export default function AutopayPage() {
  const t = useT();
  const { rules, isLoading, error, refetch } = useAutopayRules();
  const { billers } = useBillers();

  const create = useCreateAutopay();
  const update = useUpdateAutopay();
  const remove = useDeleteAutopay();

  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  /*
   * A first rule against a new reference is step-up gated.
   *
   * The service answers `403 step_up_required` with `issue: 'new_recipient'` —
   * the same guard `/send` has, applied because a standing instruction to pay an
   * unfamiliar account is exactly what an attacker would set up. Until a live
   * walk hit it, this screen showed the message in a red box and offered no way
   * through, which meant **no user could create their first auto-pay rule.**
   */
  const [stepUpNeeded, setStepUpNeeded] = useState<string | null>(null);

  const [billerId, setBillerId] = useState('');
  const [reference, setReference] = useState('');
  const [maxAmount, setMaxAmount] = useState('');
  const [payDaysBefore, setPayDaysBefore] = useState(3);

  const chosen = billers?.find((b) => b.id === billerId) ?? null;
  const refWrong =
    chosen !== null && reference.length > 0 && reference.length !== chosen.referenceLength;
  /*
   * The service refuses anything above this with `above_ceiling`. Mirrored here
   * so the form says so before the user submits — a live walk found the ceiling
   * by hitting it, which is precisely how a user would have found it.
   *
   * Mirrored, not authoritative: the server still enforces it. A client-side
   * limit that disagreed with the server would produce a form that rejects a
   * legal value, which is worse than one that occasionally forwards an illegal
   * one and shows the server's own message.
   */
  const CEILING = 2000;

  const capNumber = Number(maxAmount);
  const capWrong = maxAmount !== '' && (!Number.isFinite(capNumber) || capNumber <= 0);
  const capTooHigh = maxAmount !== '' && Number.isFinite(capNumber) && capNumber > CEILING;

  const reset = () => {
    setAdding(false);
    setBillerId('');
    setReference('');
    setMaxAmount('');
    setPayDaysBefore(3);
    setFormError(null);
  };

  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    setFormError(null);
    create.mutate(
      { billerId, reference, asset: 'PKR', maxAmount, payDaysBefore },
      {
        onSuccess: reset,
        onError: (err) => {
          if (err instanceof ApiError && err.code === 'step_up_required') {
            setStepUpNeeded(err.message);
            return;
          }
          setFormError(err instanceof ApiError ? err.message : t('autopay.createFailed'));
        },
      },
    );
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('autopay.title')} back="/bills" />

      <p className="mb-5 flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2.5 text-sm text-info">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <span>
          {t('autopay.capNotice')}
        </span>
      </p>

      {!adding && (
        <Button block className="mb-4" onClick={() => setAdding(true)}>
          <Plus className="h-4 w-4" aria-hidden /> {t('autopay.new')}
        </Button>
      )}

      {adding && (
        <form
          onSubmit={submit}
          className="mb-6 flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-e1 animate-scale-in"
        >
          <h2 className="text-sm font-semibold text-text">{t('autopay.newRule')}</h2>

          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text">{t('autopay.biller')}</span>
            <select
              value={billerId}
              onChange={(e) => setBillerId(e.target.value)}
              required
              className="rounded-lg border border-border bg-surface px-3 py-2.5 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
            >
              <option value="">{t('autopay.chooseBiller')}</option>
              {(billers ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>

          <Field
            label={t('bills.reference')}
            value={reference}
            onChange={(e) => setReference(e.target.value.trim())}
            hint={chosen ? `${chosen.referenceHint} · ${t('admin.digits', { count: chosen.referenceLength })}` : undefined}
            error={refWrong ? t('bills.referenceLength', { count: chosen?.referenceLength ?? 0 }) : null}
            inputMode="numeric"
            autoComplete="off"
          />

          <Field
            label={t('autopay.max')}
            value={maxAmount}
            onChange={(e) => setMaxAmount(e.target.value)}
            hint={`${t('autopay.maxHint')} ${t('autopay.ceiling', { amount: `${CEILING.toLocaleString()} PKR` })}`}
            error={
              capWrong
                ? t('autopay.maxInvalid')
                : capTooHigh
                  ? t('autopay.ceiling', { amount: `${CEILING.toLocaleString()} PKR` })
                  : null
            }
            inputMode="decimal"
            autoComplete="off"
          />

          {/*
            The "schedule" screen 38 asks for. The service pays this many days
            before the bill is due, so the choice is really "how much slack do I
            want if it fails" — which is what the options say, rather than
            leaving the user to infer it from a number of days.
          */}
          <fieldset>
            <legend className="mb-1.5 text-xs font-medium text-text">{t('autopay.when')}</legend>
            <div className="flex flex-wrap gap-2">
              {[
                { days: 1, label: t('autopay.dayBefore') },
                { days: 3, label: t('autopay.threeDays') },
                { days: 7, label: t('autopay.aWeek') },
              ].map((o) => (
                <button
                  key={o.days}
                  type="button"
                  onClick={() => setPayDaysBefore(o.days)}
                  aria-pressed={payDaysBefore === o.days}
                  className={cn(
                    'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    payDaysBefore === o.days
                      ? 'border-primary bg-primary text-primary-fg'
                      : 'border-border bg-surface text-text hover:bg-surface-2',
                  )}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-muted">
              {t('autopay.whenHint')}
            </p>
          </fieldset>

          {formError && (
            <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {formError}
            </p>
          )}

          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={
                !billerId ||
                !reference ||
                !maxAmount ||
                refWrong ||
                capWrong ||
                capTooHigh ||
                create.isPending
              }
            >
              {create.isPending ? t('autopay.creating') : t('autopay.create')}
            </Button>
            <Button type="button" variant="ghost" onClick={reset} disabled={create.isPending}>
              {t('p.x.cancel')}
            </Button>
          </div>
        </form>
      )}

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={3} />}

      {rules?.length === 0 && !adding && (
        <EmptyState
          icon={RefreshCw}
          title={t('autopay.none')}
          body={t('autopay.noneBody')}
        />
      )}

      {rules && rules.length > 0 && (
        <ul className="flex flex-col gap-3">
          {rules.map((r, i) => (
            <li
              key={r.id}
              className="rounded-xl border border-border bg-surface p-4 shadow-e1 animate-fade-up"
              style={{ animationDelay: `${Math.min(i, 8) * 45}ms` }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate font-semibold text-text">{r.billerName}</h3>
                  <p className="truncate font-mono text-xs text-muted">{r.reference}</p>
                </div>

                <label className="flex shrink-0 cursor-pointer items-center gap-2">
                  <span className="text-xs font-medium text-muted">
                    {r.status === 'active' ? t('autopay.on') : t('autopay.off')}
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={r.status === 'active'}
                    onChange={(e) => update.mutate({ id: r.id, body: { enabled: e.target.checked } })}
                    aria-label={t('p.x.autopayFor', { biller: r.billerName })}
                    className="size-5 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
                  />
                </label>
              </div>

              <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 border-t border-border pt-3 text-xs">
                <div>
                  <dt className="text-muted">{t('autopay.mostItMayPay')}</dt>
                  <dd className="font-semibold tabular-nums text-text">
                    {Number(r.maxAmount).toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}{' '}
                    {r.asset}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted">{t('autopay.pays')}</dt>
                  <dd className="font-medium text-text">
                    {r.payDaysBefore === 1
                      ? t('autopay.dayBeforeDue')
                      : t('autopay.daysBeforeDue', { count: r.payDaysBefore })}
                  </dd>
                </div>
                {r.lastRunAt !== null && (
                  <div>
                    <dt className="text-muted">{t('autopay.lastRun')}</dt>
                    <dd className="font-medium text-text">{formatDateTime(r.lastRunAt)}</dd>
                  </div>
                )}
                {r.nextCheckAt !== null && r.status === 'active' && (
                  <div>
                    <dt className="text-muted">{t('autopay.nextCheck')}</dt>
                    <dd className="font-medium text-text">{formatDateTime(r.nextCheckAt)}</dd>
                  </div>
                )}
              </dl>

              {/*
                `status: 'paused'` is the safeguard having fired — over cap,
                insufficient funds, or repeated biller failures. The service
                stores the reason in `lastError`, so the banner can say which,
                and `consecutiveFailures` says how persistent it has been.
                Warning colour, not danger: this is the limit working.
              */}
              {r.status === 'paused' && (
                <p className="mt-3 flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                  <span>
                    <strong className="font-semibold">{t('autopay.paused')}</strong>{' '}
                    {r.lastError ?? t('autopay.pausedFallback')}
                    {r.consecutiveFailures > 1 && (
                      <span className="block text-xs">
                        Failed {r.consecutiveFailures} times in a row.
                      </span>
                    )}
                  </span>
                </p>
              )}

              {r.status === 'cancelled' && (
                <p className="mt-3 rounded-lg bg-surface-2 px-3 py-2 text-sm text-muted">
                  {t('autopay.cancelled')}
                </p>
              )}

              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  onClick={() => setConfirmId(r.id)}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm text-muted transition-colors hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <Trash2 className="h-4 w-4" aria-hidden /> {t('action.remove')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/*
        Verifying clears the obstacle and hands the decision back — it does not
        create the rule. The same choice `/send` makes, and for a stronger
        reason: a code typed to *check identity* should not also authorise a
        standing instruction to pay an unfamiliar account every month.
        `StepUpDialog` swaps the access token for the elevated one, so the next
        press of Create simply succeeds.
      */}
      {stepUpNeeded !== null && (
        <StepUpDialog
          reason={stepUpNeeded}
          onVerified={() => setStepUpNeeded(null)}
          onCancel={() => setStepUpNeeded(null)}
        />
      )}

      <ConfirmDialog
        open={confirmId !== null}
        title={t('autopay.deleteTitle')}
        description={t('autopay.deleteBody')}
        confirmLabel={t('autopay.delete')}
        tone="danger"
        onConfirm={() => {
          if (confirmId) remove.mutate(confirmId);
          setConfirmId(null);
        }}
        onCancel={() => setConfirmId(null)}
      />
    </div>
  );
}
