'use client';

import { useState } from 'react';
import { CheckCircle2, Heart, Info, Receipt } from 'lucide-react';
import Link from 'next/link';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, ErrorState, RowSkeleton, formatDateTime } from '@/components/pay/shared';
import { useCauses, useDonate, useDonationHistory } from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { Cause, Donation } from '@/lib/payments-ii';

/**
 * `/donations` — give to a cause (web screen 41).
 *
 * ## Anonymous means anonymous to the cause, and the copy says so
 *
 * It is not anonymity from FinFusion — the donation is in the user's own ledger
 * and on their statement, and it has to be, because it is their money leaving.
 * Letting someone believe a payment is untraceable when it is fully recorded is
 * the kind of misunderstanding that matters, so the label is explicit rather
 * than a bare "Donate anonymously".
 *
 * ## The recurring option is shown as unavailable rather than hidden
 *
 * `POST /donations` accepts a `recurring` flag and deliberately rejects `true`
 * with `{ field: 'recurring', issue: 'not_implemented' }`. The screens doc lists
 * it under Notes. Rendering a disabled control with that reason is honest about
 * a planned feature; rendering an enabled one that 422s would be a trap, and
 * hiding it entirely would lose the fact that the contract already carries it.
 */
export default function DonationsPage() {
  const t = useT();
  const { causes, isLoading, error } = useCauses();
  const { page } = useDonationHistory();
  const donate = useDonate();

  const [cause, setCause] = useState<Cause | null>(null);
  const [amount, setAmount] = useState('');
  const [anonymous, setAnonymous] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState<Donation | null>(null);

  const amountNumber = Number(amount);
  const amountWrong = amount !== '' && (!Number.isFinite(amountNumber) || amountNumber <= 0);

  const give = () => {
    if (!cause) return;
    setFormError(null);
    donate.mutate(
      { causeId: cause.id, asset: 'PKR', amount, anonymous },
      {
        onSuccess: (d) => {
          setDone(d);
          setCause(null);
          setAmount('');
          setAnonymous(false);
        },
        onError: (e) =>
          setFormError(e instanceof ApiError ? e.message : t('donate.failed')),
      },
    );
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('donate.title')} />

      {done && (
        <div
          role="status"
          className="mb-5 flex items-start gap-3 rounded-xl border border-success/30 bg-success/10 px-4 py-3 animate-scale-in"
        >
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
          <div className="min-w-0">
            <p className="text-sm font-medium text-success">
              {t('donate.thanksLine', {
                amount: `${Number(done.amount).toLocaleString()} ${done.asset}`,
                cause: done.causeName,
              })}
            </p>
            <Link
              href={`/receipts/${done.id}`}
              className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-success underline-offset-4 hover:underline"
            >
              <Receipt className="h-3.5 w-3.5" aria-hidden /> {t('bills.viewReceipt')}
            </Link>
          </div>
        </div>
      )}

      {error && <ErrorState message={error} />}
      {isLoading && <RowSkeleton rows={3} />}

      {causes?.length === 0 && (
        <EmptyState icon={Heart} title={t('donate.noCauses')} body={t('donate.noCausesBody')} />
      )}

      {causes && causes.length > 0 && (
        <ul className="grid gap-3 sm:grid-cols-2">
          {causes.map((c, i) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => {
                  setCause(c);
                  setAmount('');
                  setFormError(null);
                }}
                aria-pressed={cause?.id === c.id}
                className={cn(
                  'flex h-full w-full flex-col rounded-xl border p-4 text-start shadow-e1 transition-all duration-200 animate-fade-up',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  cause?.id === c.id
                    ? 'border-primary bg-primary/5 shadow-e2'
                    : 'border-border bg-surface hover:-translate-y-0.5 hover:shadow-e2',
                )}
                style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}
              >
                <span className="flex items-start gap-2">
                  <Heart className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
                  <span className="min-w-0">
                    <span className="block font-semibold text-text">{c.name}</span>
                    <span className="block text-xs uppercase tracking-wide text-muted">
                      {c.category}
                    </span>
                  </span>
                </span>
                <span className="mt-2 text-sm text-muted">{c.summary}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {cause && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            give();
          }}
          className="mt-6 flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-e1 animate-scale-in"
        >
          <h2 className="text-sm font-semibold text-text">{t('donate.giveTo', { cause: cause.name })}</h2>

          {cause.suggested.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {cause.suggested.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setAmount(s)}
                  aria-pressed={amount === s}
                  className={cn(
                    'rounded-full border px-3 py-1.5 text-sm font-medium tabular-nums transition-colors',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    amount === s
                      ? 'border-primary bg-primary text-primary-fg'
                      : 'border-border bg-surface text-text hover:bg-surface-2',
                  )}
                >
                  {Number(s).toLocaleString()}
                </button>
              ))}
            </div>
          )}

          <Field
            label={t('donate.amount')}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={amountWrong ? t('autopay.maxInvalid') : null}
            inputMode="decimal"
          />

          <label className="flex cursor-pointer items-start gap-2 text-sm text-text">
            <input
              type="checkbox"
              checked={anonymous}
              onChange={(e) => setAnonymous(e.target.checked)}
              className="mt-0.5 size-4 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
            />
            <span>
              {t('donate.anonymous')}
              <span className="block text-xs text-muted">
                {t('donate.anonymousCause', { cause: cause.name })}
              </span>
            </span>
          </label>

          <label className="flex cursor-not-allowed items-start gap-2 text-sm text-muted">
            <input type="checkbox" disabled className="mt-0.5 size-4 rounded border-border" />
            <span>
              {t('donate.recurring')}
              <span className="flex items-center gap-1 text-xs">
                <Info className="h-3 w-3 shrink-0" aria-hidden /> {t('donate.recurringSoon')}
              </span>
            </span>
          </label>

          {formError && (
            <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {formError}
            </p>
          )}

          <div className="flex gap-2">
            <Button type="submit" disabled={!amount || amountWrong || donate.isPending}>
              {donate.isPending
                ? t('p.x.sending')
                : t('p.x.give', { amount: Number(amount || 0).toLocaleString('en-US') })}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setCause(null)}>
              {t('action.cancel')}
            </Button>
          </div>
        </form>
      )}

      {page && page.data.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 text-sm font-semibold text-text">{t('donate.yourGiving')}</h2>
          <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
            {page.data.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-text">{d.causeName}</p>
                  <p className="text-xs text-muted">
                    {formatDateTime(d.createdAt)}
                    {d.anonymous && ' · anonymous'}
                  </p>
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-text">
                  {Number(d.amount).toLocaleString()} {d.asset}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
