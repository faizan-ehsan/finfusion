'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Coins, Info, PiggyBank, TrendingUp } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  useCreatePocket,
  useOpenTerm,
  usePocket,
  useProjection,
  useUpdatePocket,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/savings/new` — start a goal or open a term deposit (web screen 56).
 *
 * ## Two products, one screen, chosen explicitly
 *
 * A goal pocket is flexible: money in and out whenever. A term deposit is fixed
 * and pays profit. They are different endpoints with different consequences, so
 * the choice is a deliberate first step rather than a checkbox further down a
 * shared form — and the copy under each states the trade-off, because "which of
 * these do I want" is the actual question a user has here.
 *
 * ## The projection is the server's arithmetic, not the browser's
 *
 * `POST /savings/projection` runs the same `dailyProfit × days` the accrual job
 * runs — not a closed-form approximation. So the figure shown before committing
 * is the figure that gets credited, to the minor unit. Recomputing it in
 * JavaScript with floating-point would produce a number that is nearly right,
 * which for money is the worst kind of wrong (ADR-006).
 *
 * The projection is therefore debounced and fetched, never derived locally.
 */
/**
 * Message **keys**, not copy — `en.ts` already had all four.
 *
 * The P4.10 translation pass wrote `savings.oneMonth` … `savings.oneYear` and
 * left this table holding the same English, so four chips rendered untranslated
 * on a screen that otherwise reads as done. Module-level tables sit outside the
 * component and so outside `useT()`, which is exactly why they get missed.
 */
const TERMS = [
  { days: 30, label: 'savings.oneMonth' },
  { days: 90, label: 'savings.threeMonths' },
  { days: 180, label: 'savings.sixMonths' },
  { days: 365, label: 'savings.oneYear' },
] as const;

export default function NewPocketPage() {
  const t = useT();
  const router = useRouter();
  const search = useSearchParams();

  /*
   * `?edit=<id>` turns this into the edit form screen 55's "Edit goal" links to.
   *
   * That link existed before this page honoured the parameter, so pressing it
   * opened an empty create form — the same dead-handoff shape as the bundle
   * link from `/topup/bundles`, and found the same way: by following it.
   */
  const editId = search.get('edit');
  const { pocket: editing } = usePocket(editId ?? '');

  const [kind, setKind] = useState<'goal' | 'term'>(
    search.get('kind') === 'term' ? 'term' : 'goal',
  );

  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [openingDeposit, setOpeningDeposit] = useState('');

  const [principal, setPrincipal] = useState('');
  const [termDays, setTermDays] = useState(90);

  const [formError, setFormError] = useState<string | null>(null);

  const createPocket = useCreatePocket();
  const openTerm = useOpenTerm();
  const updatePocket = useUpdatePocket();
  const projection = useProjection();

  /* Fill the form once the pocket being edited arrives. */
  useEffect(() => {
    if (!editing) return;
    setKind('goal');
    setName(editing.name);
    setGoal(editing.goal ?? '');
    setTargetDate(editing.targetDate?.slice(0, 10) ?? '');
  }, [editing]);

  const principalNumber = Number(principal);
  const principalValid =
    principal !== '' && Number.isFinite(principalNumber) && principalNumber > 0;

  /*
   * Ask the server what this term would pay, 400 ms after the inputs settle.
   * Every keystroke would otherwise be a request for a number the user is still
   * in the middle of choosing.
   */
  useEffect(() => {
    if (kind !== 'term' || !principalValid) {
      projection.reset();
      return;
    }
    const id = setTimeout(() => {
      projection.mutate({ principal, termDays, asset: 'PKR' });
    }, 400);
    return () => clearTimeout(id);
    // `projection` is a stable TanStack mutation object; including it would
    // restart the debounce on every state change of the mutation itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, principal, principalValid, termDays]);

  const projected = projection.data ?? null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const onError = (err: unknown) =>
      setFormError(err instanceof ApiError ? err.message : t('savings.createFailed'));

    if (editing) {
      updatePocket.mutate(
        {
          id: editing.id,
          body: {
            name: name.trim(),
            goal: goal || undefined,
            targetDate: targetDate || undefined,
          },
        },
        { onSuccess: () => router.push(`/savings/${editing.id}`), onError },
      );
      return;
    }

    if (kind === 'term') {
      openTerm.mutate(
        { name: name.trim(), asset: 'PKR', principal, termDays },
        { onSuccess: (p) => router.push(`/savings/${p.id}`), onError },
      );
    } else {
      createPocket.mutate(
        {
          name: name.trim(),
          asset: 'PKR',
          goal: goal || undefined,
          targetDate: targetDate || undefined,
          openingDeposit: openingDeposit || undefined,
        },
        { onSuccess: (p) => router.push(`/savings/${p.id}`), onError },
      );
    }
  };

  const busy = createPocket.isPending || openTerm.isPending || updatePocket.isPending;
  const canSubmit =
    name.trim() !== '' && (editing !== null || kind === 'goal' || principalValid) && !busy;

  const fmt = (v: string | number) =>
    Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader
        title={editing ? t('savings.editGoal') : t('savings.startSaving')}
        back={editing ? `/savings/${editing.id}` : '/savings'}
      />

      {/* --- Which product ------------------------------------------------
          Hidden when editing: a pocket's kind is fixed once it exists, and the
          service will not turn a goal into a term deposit. Offering the choice
          would be offering something that cannot happen. */}
      <div
        role="radiogroup"
        aria-label={t('savings.forHowLong')}
        className={cn('mb-6 grid gap-3 sm:grid-cols-2', editing && 'hidden')}
      >
        {(
          [
            {
              id: 'goal' as const,
              icon: PiggyBank,
              title: t('savings.goalKind'),
              blurb: t('savings.goalBlurb'),
            },
            {
              id: 'term' as const,
              icon: Coins,
              title: t('savings.termKind'),
              blurb: t('savings.termBlurb'),
            },
          ]
        ).map((opt) => (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={kind === opt.id}
            onClick={() => setKind(opt.id)}
            className={cn(
              'flex flex-col gap-2 rounded-xl border p-4 text-start transition-all duration-200',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              kind === opt.id
                ? 'border-primary bg-primary/5 shadow-e2'
                : 'border-border bg-surface shadow-e1 hover:-translate-y-0.5 hover:shadow-e2',
            )}
          >
            <opt.icon
              className={cn('h-5 w-5', kind === opt.id ? 'text-primary' : 'text-muted')}
              aria-hidden
            />
            <span className="text-sm font-semibold text-text">{opt.title}</span>
            <span className="text-xs text-muted">{opt.blurb}</span>
          </button>
        ))}
      </div>

      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field
          label={t('savings.nameIt')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          hint={kind === 'goal' ? t('p.x.goalPh') : t('p.x.termPh')}
          autoComplete="off"
          autoFocus
        />

        {kind === 'goal' ? (
          <>
            <Field
              label={t('savings.targetAmount')}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              hint={t('savings.targetAmountHint')}
              inputMode="decimal"
            />

            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-text">{t('savings.targetDate')}</span>
              <input
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                className="rounded-lg border border-border bg-surface px-3 py-2.5 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              />
            </label>

            <Field
              label={t('savings.opening')}
              value={openingDeposit}
              onChange={(e) => setOpeningDeposit(e.target.value)}
              hint={t('savings.openingHint')}
              inputMode="decimal"
            />
          </>
        ) : (
          <>
            <Field
              label={t('savings.lockAmount', { asset: 'PKR' })}
              value={principal}
              onChange={(e) => setPrincipal(e.target.value)}
              inputMode="decimal"
            />

            <fieldset>
              <legend className="mb-1.5 text-xs font-medium text-text">{t('savings.forHowLong')}</legend>
              <div className="flex flex-wrap gap-2">
                {/*
                  The loop variable is `term`, not `t`.

                  It was `t`, which shadowed the translator for the whole body of
                  this map — so `t(...)` was unreachable exactly where the label
                  needed translating, and the four chips stayed English. Worth a
                  note because the shadowing is not a style problem here: it is
                  the mechanism by which the bug was possible.
                */}
                {TERMS.map((term) => (
                  <button
                    key={term.days}
                    type="button"
                    onClick={() => setTermDays(term.days)}
                    aria-pressed={termDays === term.days}
                    className={cn(
                      'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors',
                      'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      termDays === term.days
                        ? 'border-primary bg-primary text-primary-fg'
                        : 'border-border bg-surface text-text hover:bg-surface-2',
                    )}
                  >
                    {t(term.label)}
                  </button>
                ))}
              </div>
            </fieldset>

            {/* --- ProjectionCard ---------------------------------------- */}
            {principalValid && (
              <div
                className={cn(
                  'rounded-xl border p-4 transition-opacity',
                  projected ? 'border-success/30 bg-success/5' : 'border-border bg-surface',
                  projection.isPending && 'opacity-60',
                )}
              >
                <h2 className="flex items-center gap-2 text-sm font-semibold text-text">
                  <TrendingUp className="h-4 w-4 text-success" aria-hidden /> {t('savings.wouldEarn')}
                </h2>

                {projection.isPending && !projected && (
                  <p className="mt-2 text-sm text-muted">{t('savings.workingOut')}</p>
                )}

                {projected && (
                  <>
                    <p className="mt-2 text-2xl font-bold tabular-nums text-success">
                      +{fmt(projected.projectedProfit)}{' '}
                      <span className="text-sm font-medium text-muted">PKR</span>
                    </p>
                    <dl className="mt-3 space-y-1 border-t border-success/20 pt-3 text-xs">
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">{t('savings.youLockAway')}</dt>
                        <dd className="font-medium tabular-nums text-text">
                          {fmt(projected.principal)} PKR
                        </dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">{t('savings.rate')}</dt>
                        <dd className="font-medium text-text">
                          {(projected.rateBps / 100).toFixed(2)}% a year
                        </dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">{t('savings.youGetBack')}</dt>
                        <dd className="font-semibold tabular-nums text-text">
                          {fmt(Number(projected.principal) + Number(projected.projectedProfit))} PKR
                        </dd>
                      </div>
                    </dl>
                    <p className="mt-3 flex items-start gap-1.5 text-xs text-muted">
                      <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
                      {t('savings.accrualNote')}
                    </p>
                  </>
                )}
              </div>
            )}
          </>
        )}

        {formError && (
          <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {formError}
          </p>
        )}

        <Button type="submit" block disabled={!canSubmit}>
          {busy
            ? t('savings.creating')
            : editing
              ? t('savings.updateGoal')
              : kind === 'term'
                ? t('savings.lockAway', { amount: `${principal ? fmt(principal) : ''} PKR` })
                : t('savings.create')}
        </Button>
      </form>
    </div>
  );
}
