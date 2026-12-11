'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, Gavel, Info, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DateText, Money, useErrorText } from '@/components/merchant/ui';
import { ReasonLabel } from '@/components/merchant/disputes';
import { adminDisputes, ADMIN_DISPUTE_TABS, type PlatformDispute } from '@/lib/admin-disputes';
import type { DisputeState } from '@/lib/merchant-api';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * `/admin/disputes` — the dispute resolution center's queue (admin #27, P6.12).
 *
 * The step of P06's "open → evidence → review → resolved" that belongs to
 * neither side. Until P6.12 it had no screen: the service decided disputes
 * through `POST /admin/disputes/:id/decide`, and a reviewer had to call it by
 * hand. The queue opens on the disputes **waiting for a decision**, oldest
 * first — the order the service returns them, because the oldest has waited
 * longest — with tabs for the earlier and the finished states.
 *
 * Live disputes only: a test-mode dispute is decided in its business's own
 * sandbox (*Decide (test)* on the portal).
 */
export default function AdminDisputesPage() {
  const t = useT();
  const errorText = useErrorText();
  const [tab, setTab] = useState<DisputeState>('review');
  const [rows, setRows] = useState<PlatformDispute[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (state: DisputeState, cursor: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const page = await adminDisputes.queue(state, cursor);
        setRows((prev) => (cursor && prev ? [...prev, ...page.data] : page.data));
        setNext(page.meta.hasMore ? page.meta.nextCursor : null);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(false);
      }
    },
    [errorText],
  );

  useEffect(() => {
    setRows(null);
    void load(tab, null);
  }, [tab, load]);

  return (
    <div className="p-6">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-text">
            <Gavel className="h-5 w-5 text-primary" aria-hidden />
            {t('adm.disp.title')}
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-muted">{t('adm.disp.subtitle')}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load(tab, null)} disabled={loading}>
          <RefreshCw className="h-4 w-4" aria-hidden /> {t('admin.refresh')}
        </Button>
      </header>

      <p className="mb-5 flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2.5 text-sm text-info">
        <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <span>{t('adm.disp.reviewerNote')}</span>
      </p>

      <div role="tablist" aria-label={t('adm.disp.tabs')} className="mb-4 flex flex-wrap gap-2">
        {ADMIN_DISPUTE_TABS.map((s) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={tab === s}
            onClick={() => setTab(s)}
            data-testid={`tab-${s}`}
            className={cn(
              'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              tab === s ? 'border-primary bg-primary text-primary-fg' : 'border-border bg-surface text-muted hover:text-text',
            )}
          >
            {t(`adm.disp.tab.${s}` as MessageKey)}
          </button>
        ))}
      </div>

      {error && (
        <p role="alert" className="mb-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      {!rows && !error && (
        <div className="space-y-2" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-14 animate-pulse rounded-xl bg-surface-2" />
          ))}
        </div>
      )}

      {rows && rows.length === 0 && (
        <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
          <p className="font-medium text-text">{t('adm.disp.emptyTitle')}</p>
          <p className="mt-1 text-sm text-muted">{t('adm.disp.emptyBody')}</p>
        </div>
      )}

      {rows && rows.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-sm" data-testid="dispute-queue">
            <caption className="sr-only">{t(`adm.disp.tab.${tab}` as MessageKey)}</caption>
            <thead className="bg-surface-2">
              <tr>
                <Th>{t('adm.disp.col.business')}</Th>
                <Th>{t('adm.disp.col.reason')}</Th>
                <Th className="text-end">{t('adm.disp.col.amount')}</Th>
                <Th className="hidden md:table-cell">{t('adm.disp.col.source')}</Th>
                <Th className="hidden md:table-cell">{t('adm.disp.col.opened')}</Th>
                <Th className="hidden lg:table-cell">{t('adm.disp.col.when')}</Th>
                <Th>
                  <span className="sr-only">{t('adm.disp.back')}</span>
                </Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((d) => (
                <tr key={d.id} className="bg-surface transition-colors hover:bg-surface-2">
                  <td className="px-4 py-3 font-medium text-text">
                    <bdi>{d.merchant.name}</bdi>
                  </td>
                  <td className="px-4 py-3 text-muted">
                    <ReasonLabel code={d.reasonCode} />
                  </td>
                  <td className="px-4 py-3 text-end">
                    <Money value={d.amount} asset={d.asset} strong />
                  </td>
                  <td className="hidden px-4 py-3 text-muted md:table-cell">{t(`adm.disp.source.${d.source}` as MessageKey)}</td>
                  <td className="hidden px-4 py-3 text-muted md:table-cell">
                    <DateText iso={d.createdAt} />
                  </td>
                  <td className="hidden px-4 py-3 text-muted lg:table-cell">
                    <DateText iso={d.resolvedAt ?? d.submittedAt ?? d.evidenceDueAt} time />
                  </td>
                  <td className="px-4 py-3 text-end">
                    <Link
                      href={`/admin/disputes/${d.id}`}
                      className="inline-flex items-center gap-1 rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      aria-label={t('adm.disp.openAria', { name: d.merchant.name, amount: `${d.amount} ${d.asset}` })}
                    >
                      <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {next && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" size="sm" onClick={() => void load(tab, next)} loading={loading}>
            {t('adm.disp.more')}
          </Button>
        </div>
      )}
    </div>
  );
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return <th className={cn('px-4 py-2.5 text-start text-xs font-semibold uppercase tracking-wider text-muted', className)}>{children}</th>;
}
