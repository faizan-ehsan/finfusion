'use client';

import { useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Package, X } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { useBundles, useOperators } from '@/lib/use-payments-ii';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { Bundle } from '@/lib/payments-ii';

/**
 * `/topup/bundles` — the bundle catalogue (web screen 40).
 *
 * A browsing screen, not a paying one: choosing a bundle here hands off to
 * `/topup` with the choice in the query string, because the number to recharge
 * lives there and duplicating that form would give the app two places to enter a
 * phone number that must stay in step.
 *
 * The doc asks for a details modal. It is a `<dialog>`-shaped panel with focus
 * handling rather than a library: one modal does not justify a dependency, and
 * the semantics needed here are a labelled region, Escape to close, and a return
 * of focus.
 */
/**
 * Message **keys**, not copy.
 *
 * A module-level table sits outside the component and therefore outside
 * `useT()`, which is how three filter chips stayed English on a screen the
 * P4.10 pass marked translated. Keys here, `t()` at the call site.
 */
const KINDS = [
  { id: 'all', label: 'topup.kindAll' },
  { id: 'data', label: 'topup.kindData' },
  { id: 'calls', label: 'topup.kindCalls' },
  { id: 'combo', label: 'topup.kindCombo' },
] as const;

export default function BundlesPage() {
  const t = useT();
  const router = useRouter();
  const search = useSearchParams();

  const [operatorId, setOperatorId] = useState(search.get('operator') ?? 'all');
  const [kind, setKind] = useState<(typeof KINDS)[number]['id']>('all');
  const [detail, setDetail] = useState<Bundle | null>(null);

  const { operators } = useOperators();
  const { bundles, isLoading, error } = useBundles(
    operatorId === 'all' ? undefined : operatorId,
  );

  const rows = useMemo(
    () => (bundles ?? []).filter((b) => kind === 'all' || b.kind === kind),
    [bundles, kind],
  );

  const operatorName = (id: string) => operators?.find((o) => o.id === id)?.name ?? '';

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('topup.bundlesTitle')} back="/topup" />

      <div className="mb-5 flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted">{t('topup.network')}</span>
          <select
            value={operatorId}
            onChange={(e) => setOperatorId(e.target.value)}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
          >
            <option value="all">{t('topup.allNetworks')}</option>
            {(operators ?? []).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>

        <div role="group" aria-label={t('topup.filterType')} className="flex gap-2">
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              onClick={() => setKind(k.id)}
              aria-pressed={kind === k.id}
              className={cn(
                'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                kind === k.id
                  ? 'border-primary bg-primary text-primary-fg'
                  : 'border-border bg-surface text-muted hover:bg-surface-2 hover:text-text',
              )}
            >
              {t(k.label)}
            </button>
          ))}
        </div>
      </div>

      {error && <ErrorState message={error} />}
      {isLoading && <RowSkeleton rows={4} />}

      {rows.length === 0 && !isLoading && (
        <EmptyState
          icon={Package}
          title={t('topup.noBundles')}
          body={t('topup.noBundlesBody')}
        />
      )}

      <ul className="grid gap-3 sm:grid-cols-2">
        {rows.map((b, i) => (
          <li key={b.id}>
            <button
              type="button"
              onClick={() => setDetail(b)}
              className="flex h-full w-full flex-col rounded-xl border border-border bg-surface p-4 text-start shadow-e1 transition-[transform,box-shadow] duration-200 animate-fade-up hover:-translate-y-0.5 hover:shadow-e2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              style={{ animationDelay: `${Math.min(i, 10) * 30}ms` }}
            >
              <span className="flex items-start justify-between gap-2">
                <span className="text-sm font-semibold text-text">{b.name}</span>
                <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium uppercase text-primary">
                  {b.kind}
                </span>
              </span>
              <span className="mt-1 text-xs text-muted">{b.summary}</span>
              <span className="mt-3 text-base font-bold tabular-nums text-text">
                {Number(b.price).toLocaleString()} PKR
                <span className="ms-1 text-xs font-normal text-muted">· {b.validityDays} days</span>
              </span>
              {operatorId === 'all' && (
                <span className="mt-1 text-xs text-muted">{operatorName(b.operatorId)}</span>
              )}
            </button>
          </li>
        ))}
      </ul>

      {detail && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 sm:items-center animate-fade-in"
          onClick={() => setDetail(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setDetail(null);
          }}
          role="presentation"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="bundle-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-xl border border-border bg-surface p-5 shadow-e3 animate-scale-in"
          >
            <div className="flex items-start justify-between gap-3">
              <h2 id="bundle-title" className="text-base font-semibold text-text">
                {detail.name}
              </h2>
              <button
                type="button"
                onClick={() => setDetail(null)}
                aria-label={t('action.close')}
                autoFocus
                className="rounded-md p-1 text-muted transition-colors hover:bg-surface-2 hover:text-text focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>

            <p className="mt-2 text-sm text-muted">{detail.summary}</p>

            <dl className="mt-4 space-y-2 border-t border-border pt-3 text-sm">
              <Row label={t('topup.network')} value={operatorName(detail.operatorId)} />
              <Row label={t('topup.type')} value={detail.kind} />
              <Row label={t('topup.validFor')} value={t('topup.days', { count: detail.validityDays })} />
              <Row label={t('topup.price')} value={`${Number(detail.price).toLocaleString()} PKR`} />
            </dl>

            <Button
              block
              className="mt-5"
              onClick={() =>
                router.push(`/topup?operator=${detail.operatorId}&bundle=${detail.id}`)
              }
            >
              {t('topup.chooseBundle')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="font-medium capitalize text-text">{value}</dd>
    </div>
  );
}
