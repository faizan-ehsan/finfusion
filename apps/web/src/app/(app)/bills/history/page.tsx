'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Download, FileText, Receipt, RotateCw } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, RowSkeleton, StatusPill, formatDateTime } from '@/components/pay/shared';
import { useBillHistory } from '@/lib/use-payments-ii';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * `/bills/history` — bills already looked up or paid (web screen 37).
 *
 * ## Filters are client-side, and that is a decision with a limit
 *
 * The endpoint returns the most recent `limit` bills. Filtering those in the
 * browser is instant and correct *for what was fetched* — which is why the
 * footer says how many rows are in play whenever `hasMore` is true. A filter
 * that silently searches only the first twenty of two hundred rows is the kind
 * of thing that makes someone conclude a payment never happened.
 *
 * ## Export is CSV, generated locally
 *
 * The doc asks for export. A client-side CSV needs no endpoint, no job, and no
 * temporary file with someone's payment history sitting in object storage
 * waiting to be cleaned up. The data is already in the browser.
 */
export default function BillHistoryPage() {
  const t = useT();
  const { page, isLoading, error, refetch } = useBillHistory(50);
  const [biller, setBiller] = useState('all');
  const [from, setFrom] = useState('');

  const bills = page?.data ?? null;

  const billerNames = useMemo(
    () => [...new Set((bills ?? []).map((b) => b.billerName))].sort(),
    [bills],
  );

  const rows = useMemo(() => {
    if (!bills) return null;
    const cutoff = from ? new Date(from).getTime() : null;
    return bills.filter((b) => {
      if (biller !== 'all' && b.billerName !== biller) return false;
      if (cutoff !== null && new Date(b.dueDate).getTime() < cutoff) return false;
      return true;
    });
  }, [bills, biller, from]);

  const exportCsv = () => {
    if (!rows || rows.length === 0) return;
    const header = ['Biller', 'Reference', 'Period', 'Due', 'Amount', 'Surcharge', 'Fee', 'Total', 'Asset', 'Status'];
    const body = rows.map((b) => [
      b.billerName,
      b.reference,
      b.period,
      b.dueDate,
      b.amount,
      b.surcharge,
      b.fee,
      b.total,
      b.asset,
      b.status,
    ]);
    // Quote every field and double any embedded quote — the same RFC 4180 rules
    // the payout uploader parses by. A biller called `Sui Gas, North` would
    // otherwise split into two columns in the user's spreadsheet.
    const csv = [header, ...body]
      .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\r\n');

    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `finfusion-bills-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const fmt = (v: string) =>
    Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <PageHeader title={t('bills.historyTitle')} back="/bills" />

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={5} />}

      {rows && bills && bills.length > 0 && (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted">{t('bills.filterBiller')}</span>
              <select
                value={biller}
                onChange={(e) => setBiller(e.target.value)}
                className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="all">{t('bills.filterAll')}</option>
                {billerNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted">{t('bills.filterFrom')}</span>
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              />
            </label>

            <Button variant="outline" size="sm" onClick={exportCsv} disabled={rows.length === 0}>
              <Download className="h-4 w-4" aria-hidden /> {t('bills.export')}
            </Button>
          </div>

          {rows.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-10 text-center">
              <p className="text-sm font-medium text-text">{t('bills.noFilterMatch')}</p>
              <button
                type="button"
                onClick={() => {
                  setBiller('all');
                  setFrom('');
                }}
                className="mt-3 text-sm font-medium text-primary underline-offset-4 hover:underline"
              >
                {t('bills.clearFilters')}
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border">
              <table className="w-full text-sm">
                <caption className="sr-only">{t('p.x.billsCaption')}</caption>
                <thead className="bg-surface-2">
                  <tr>
                    <Th>{t('p.x.biller')}</Th>
                    <Th>{t('p.x.period')}</Th>
                    <Th>{t('p.x.due')}</Th>
                    <Th className="text-end">{t('p.x.total')}</Th>
                    <Th>{t('p.x.status')}</Th>
                    <Th><span className="sr-only">{t('p.x.actions')}</span></Th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((b) => (
                    <tr key={b.id} className="bg-surface transition-colors hover:bg-surface-2">
                      <td className="px-3 py-3">
                        <span className="block font-medium text-text">{b.billerName}</span>
                        <span className="block font-mono text-xs text-muted">{b.reference}</span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-muted">{b.period}</td>
                      <td className="whitespace-nowrap px-3 py-3 text-muted">
                        {formatDateTime(b.dueDate)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-end font-medium tabular-nums text-text">
                        {fmt(b.total)} {b.asset}
                      </td>
                      <td className="px-3 py-3">
                        <StatusPill status={b.status} />
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-end">
                        {b.status === 'paid' && b.entryId ? (
                          <Link
                            href={`/receipts/${b.entryId}`}
                            className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline"
                          >
                            <Receipt className="h-4 w-4" aria-hidden /> {t('bills.receipt')}
                          </Link>
                        ) : (
                          <Link
                            href={`/bills/${b.billerId}?reference=${encodeURIComponent(b.reference)}`}
                            className="inline-flex items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline"
                          >
                            <RotateCw className="h-4 w-4" aria-hidden /> {t('bills.payAgain')}
                          </Link>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {page?.meta.hasMore && (
                <p className="border-t border-border bg-surface px-3 py-2 text-xs text-muted">
                  {t('bills.showingRecent', { count: rows.length })}
                </p>
              )}
            </div>
          )}
        </>
      )}

      {bills?.length === 0 && (
        <EmptyState
          icon={FileText}
          title={t('bills.noHistory')}
          body={t('bills.noHistoryBody')}
        />
      )}
    </div>
  );
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th
      scope="col"
      className={cn('whitespace-nowrap px-3 py-2 text-start text-xs font-semibold text-muted', className)}
    >
      {children}
    </th>
  );
}
