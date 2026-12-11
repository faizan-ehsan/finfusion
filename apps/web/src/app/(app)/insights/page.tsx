'use client';

import { useMemo, useState } from 'react';
import { PieChart, Sparkles, Store, Target, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, ErrorState, RowSkeleton, formatDateTime } from '@/components/pay/shared';
import { CategoryDonut, type DonutSlice } from '@/components/insights/category-donut';
import { CashflowChart } from '@/components/insights/cashflow-chart';
import {
  useBudgets,
  useCashflow,
  useCategories,
  useCategorisedTransactions,
  useRecategorise,
  useRemoveBudget,
  useSetBudget,
  useSpend,
} from '@/lib/use-payments-ii';
import { useWallets } from '@/lib/money';
import { major } from '@/lib/minor';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/insights` — where the money went (web screen 17).
 *
 * ## The categoriser's uncertainty is the feature, not a defect to hide
 *
 * P4.9's `RuleCategorizer` scores every classification and anything under
 * `REVIEW_THRESHOLD` (0.7) is flagged for review. This screen surfaces exactly
 * those rows, ahead of the confident ones — because asking someone to audit nine
 * hundred correct guesses is asking them to audit none, and the whole value of
 * manual override is that it is aimed at the rows that need it.
 *
 * A correction is durable: the service marks the row `source = 'manual'` and a
 * database trigger protects it from being overwritten when the automatic pass
 * runs again. So the copy says "we will remember" and means it. When M12 swaps
 * the rule engine for a model, these corrections survive — which is also what
 * makes them worth collecting now.
 *
 * ## Every figure is one query away from every other
 *
 * A recategorisation moves a transaction between slices of the donut, between
 * bars of the cashflow, and possibly across a budget line. `useRecategorise`
 * invalidates all of `['insights']` rather than one view, because two totals
 * that disagree on the same screen destroy trust in both.
 */

/**
 * Slice colours, in the order categories appear.
 *
 * Token-backed so they theme with the app rather than being a fixed palette
 * that looks right in light mode and muddy in dark. Cycled — a user with more
 * than eight spending categories gets repeats, which is better than
 * introducing off-palette colours nobody chose.
 */
const SLICE_COLORS = [
  'var(--color-primary)',
  'var(--color-accent)',
  'var(--color-violet)',
  'var(--color-info)',
  'var(--color-success)',
  'var(--color-warning)',
  'var(--color-danger)',
  'var(--color-text-muted)',
];

/** First day of the month, and today, as `YYYY-MM-DD`. */
function defaultRange(): { from: string; to: string } {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(first), to: iso(now) };
}

export default function InsightsPage() {
  const t = useT();
  const [range, setRange] = useState(defaultRange);

  const { spend, isLoading, error } = useSpend(range.from, range.to);
  const { months } = useCashflow(6);
  const { categories } = useCategories();
  const { budgets } = useBudgets();
  const { transactions } = useCategorisedTransactions({ review: true, limit: 25 });
  const { wallets } = useWallets();

  /*
   * Asset → scale, from the user's own wallets. Falls back to 2, which is right
   * for every currency this product currently supports except the ones it does
   * not yet hold — and a wrong-by-two-decimals figure in a review list is
   * visible rather than silent, so the fallback fails loudly enough to notice.
   */
  const scaleOf = useMemo(() => {
    const byAsset = new Map((wallets ?? []).map((w) => [w.asset, w.scale]));
    return (asset: string) => byAsset.get(asset) ?? 2;
  }, [wallets]);

  const recategorise = useRecategorise();
  const setBudget = useSetBudget();
  const removeBudget = useRemoveBudget();

  const [budgetCategory, setBudgetCategory] = useState('');
  const [budgetAmount, setBudgetAmount] = useState('');
  const [budgetError, setBudgetError] = useState<string | null>(null);

  const slices: DonutSlice[] = useMemo(
    () =>
      (spend?.categories ?? []).map((c, i) => ({
        id: c.slug,
        label: c.label,
        value: Number(c.total),
        color: SLICE_COLORS[i % SLICE_COLORS.length],
      })),
    [spend],
  );

  const cashflowPoints = useMemo(
    () =>
      (months ?? []).map((m) => ({
        period: m.month,
        inflow: Number(m.in),
        // `spent` rather than `out`: `out` includes money moved into savings,
        // which is not spending and would make a good month look like a bad one.
        outflow: Number(m.spent),
      })),
    [months],
  );

  const fmt = (v: string | number) =>
    Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const saveBudget = (e: React.FormEvent) => {
    e.preventDefault();
    setBudgetError(null);
    setBudget.mutate(
      { category: budgetCategory, asset: 'USD', amount: budgetAmount },
      {
        onSuccess: () => {
          setBudgetCategory('');
          setBudgetAmount('');
        },
        onError: (err) =>
          setBudgetError(err instanceof ApiError ? err.message : t('insights.budgetFailed')),
      },
    );
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <PageHeader title={t('insights.title')} />

      {/* --- Period ------------------------------------------------------- */}
      <div className="mb-6 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted">{t('insights.from')}</span>
          <input
            type="date"
            value={range.from}
            max={range.to}
            onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted">{t('insights.to')}</span>
          <input
            type="date"
            value={range.to}
            min={range.from}
            onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </label>
        <Button variant="ghost" size="sm" onClick={() => setRange(defaultRange())}>
          {t('insights.thisMonth')}
        </Button>
      </div>

      {error && <ErrorState message={error} />}
      {isLoading && <RowSkeleton rows={4} />}

      {spend && slices.length === 0 && (
        <EmptyState
          icon={PieChart}
          title={t('insights.nothingPeriod')}
          body={t('insights.nothingPeriodBody')}
        />
      )}

      {/* --- Spend by category -------------------------------------------- */}
      {spend && slices.length > 0 && (
        <section className="mb-8 rounded-xl border border-border bg-surface p-5 shadow-e1">
          <h2 className="mb-4 text-sm font-semibold text-text">{t('insights.whereItWent')}</h2>
          <CategoryDonut slices={slices} asset={spend.currency} />

          {spend.excluded.length > 0 && (
            <p className="mt-4 border-t border-border pt-3 text-xs text-muted">
              {t('insights.notCounted', {
                list: spend.excluded.map((e) => `${e.label} (${fmt(e.total)})`).join(', '),
              })}
            </p>
          )}
        </section>
      )}

      {/* --- Cashflow ------------------------------------------------------ */}
      {cashflowPoints.length > 0 && (
        <section className="mb-8 rounded-xl border border-border bg-surface p-5 shadow-e1">
          <h2 className="mb-1 text-sm font-semibold text-text">{t('insights.inAndOut')}</h2>
          <p className="mb-4 text-xs text-muted">
            {t('insights.inAndOutHint')}
          </p>
          <CashflowChart months={cashflowPoints} asset="USD" />
        </section>
      )}

      {/* --- Merchants ----------------------------------------------------- */}
      {spend && spend.merchants.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-text">
            <Store className="h-4 w-4 text-muted" aria-hidden /> {t('insights.whoYouPaid')}
          </h2>
          <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
            {spend.merchants.map((m) => (
              <li key={m.name} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-text">{m.name}</p>
                  <p className="text-xs text-muted">
                    {m.count === 1 ? t('insights.onePayment') : t('insights.payments', { count: m.count })}
                  </p>
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-text">
                  {fmt(m.total)} {spend.currency}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* --- Needs review -------------------------------------------------- */}
      {transactions && transactions.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-text">
            <Sparkles className="h-4 w-4 text-accent" aria-hidden /> {t('insights.worthCheck')}
          </h2>
          <p className="mb-3 text-xs text-muted">
            {t('insights.worthCheckHint')}
          </p>

          <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
            {transactions.map((tx) => (
              <li
                key={`${tx.kind}:${tx.id}`}
                className="flex flex-wrap items-center gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-text">
                    {tx.counterparty ?? t('p.x.payment')}
                  </p>
                  <p className="text-xs text-muted">
                    {formatDateTime(tx.occurredAt)} ·{' '}
                    <span className="tabular-nums">
                      {major(tx.amountMinor, scaleOf(tx.asset))} {tx.asset}
                    </span>
                  </p>
                </div>

                <label className="shrink-0">
                  <span className="sr-only">
                    {t('p.x.categoryFor', { name: tx.counterparty ?? t('p.x.thisPayment') })}
                  </span>
                  <select
                    value={tx.category}
                    onChange={(e) =>
                      recategorise.mutate({ kind: tx.kind, id: tx.id, category: e.target.value })
                    }
                    disabled={recategorise.isPending}
                    className="rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
                  >
                    {(categories ?? []).map((c) => (
                      <option key={c.slug} value={c.slug}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* --- Budgets -------------------------------------------------------- */}
      <section>
        <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-text">
          <Target className="h-4 w-4 text-primary" aria-hidden /> {t('insights.budgets')}
        </h2>

        {budgets && budgets.length > 0 && (
          <ul className="mb-4 flex flex-col gap-2">
            {budgets.map((b) => (
              <li
                key={b.id}
                className="rounded-xl border border-border bg-surface p-4 shadow-e1"
              >
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm font-medium capitalize text-text">
                    {categories?.find((c) => c.slug === b.category)?.label ?? b.category}
                  </span>
                  <span className="text-sm tabular-nums text-muted">
                    <span
                      className={cn(
                        'font-semibold',
                        b.overBudget ? 'text-danger' : 'text-text',
                      )}
                    >
                      {fmt(b.spent)}
                    </span>{' '}
                    / {fmt(b.amount)} {b.asset}
                  </span>
                </div>

                <div
                  aria-hidden
                  className="mt-2 h-2 w-full overflow-hidden rounded-full bg-surface-2"
                >
                  <div
                    className={cn(
                      'h-full rounded-full transition-[width] duration-500 ease-out',
                      b.overBudget ? 'bg-danger' : b.usedPercent > 80 ? 'bg-warning' : 'bg-primary',
                    )}
                    style={{ width: `${Math.min(100, b.usedPercent)}%` }}
                  />
                </div>

                <div className="mt-2 flex items-center justify-between gap-3">
                  <p className="text-xs text-muted">
                    {b.overBudget
                      ? t('insights.over', { amount: `${fmt(Number(b.spent) - Number(b.amount))} ${b.asset}` })
                      : t('insights.left', { amount: `${fmt(b.remaining)} ${b.asset}` })}
                  </p>
                  <button
                    type="button"
                    onClick={() => removeBudget.mutate(b.id)}
                    aria-label={t('p.x.removeBudget', { category: b.category })}
                    className="rounded-md p-1 text-muted transition-colors hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <form
          onSubmit={saveBudget}
          className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface p-4 shadow-e1"
        >
          <label className="flex min-w-40 flex-1 flex-col gap-1">
            <span className="text-xs font-medium text-text">{t('insights.category')}</span>
            <select
              value={budgetCategory}
              onChange={(e) => setBudgetCategory(e.target.value)}
              required
              className="rounded-lg border border-border bg-surface px-3 py-2.5 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
            >
              <option value="">{t('insights.chooseCategory')}</option>
              {(categories ?? [])
                .filter((c) => c.isSpending)
                .map((c) => (
                  <option key={c.slug} value={c.slug}>
                    {c.label}
                  </option>
                ))}
            </select>
          </label>

          <Field
            label={t('insights.monthlyLimit', { asset: 'USD' })}
            value={budgetAmount}
            onChange={(e) => setBudgetAmount(e.target.value)}
            inputMode="decimal"
            className="min-w-40 flex-1"
          />

          <Button type="submit" disabled={!budgetCategory || !budgetAmount || setBudget.isPending}>
            {setBudget.isPending ? t('insights.savingBudget') : t('insights.setBudget')}
          </Button>

          {budgetError && (
            <p role="alert" className="w-full rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {budgetError}
            </p>
          )}
        </form>
      </section>
    </div>
  );
}
