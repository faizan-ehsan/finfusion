'use client';

import { useState } from 'react';
import { motion } from 'framer-motion';
import { Ban, Download, Info, RefreshCw, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatusPill, formatDateTime } from '@/components/pay/shared';
import {
  useDecideBatch,
  useCancelBatch,
  usePayoutBatch,
  usePayoutBatches,
  usePayoutItems,
} from '@/lib/use-payments-ii';
import { payouts } from '@/lib/payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/admin/payouts` — payout oversight (admin screen 22).
 *
 * ## Dual approval is the point, and it is enforced on the server
 *
 * The doc's note is "business dual-approval". A batch over the auto-approval
 * limit sits in `awaiting_approval` and pays nothing until `POST
 * /payouts/batches/:id/approve` is called. The failure mode dual approval
 * actually has is not fraud — it is **a payroll everybody assumes has run**.
 * Which is why the service also notifies the creator that it has *not* gone, and
 * why the waiting batches are pulled to the top of this screen rather than being
 * left to be discovered by scrolling.
 *
 * ## Hold and release map onto what exists
 *
 * "Hold" is `requireApproval` at upload plus the `awaiting_approval` state;
 * "release" is approve. Cancel is the terminal alternative. There is no separate
 * hold endpoint and this screen does not pretend there is.
 *
 * ## Scope: this is the operator's own batches
 *
 * `GET /payouts/batches` is scoped to the caller (`user.sub`). A genuine
 * cross-tenant admin view needs an admin-scoped endpoint with the audit trail
 * the admin screens doc requires — that is service work, not something to fake
 * by widening a user query. Recorded in `docs/known-gaps.md`; the table here is
 * what that endpoint will slot into.
 */
export default function AdminPayoutsPage() {
  const t = useT();
  const { batches, isLoading, error, refetch } = usePayoutBatches();
  const [selected, setSelected] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);

  const decide = useDecideBatch();
  const cancel = useCancelBatch();

  const { batch } = usePayoutBatch(selected ?? '');
  const { items } = usePayoutItems(selected ?? '');

  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : t('error.generic'));

  const fmt = (v: string) =>
    Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const download = async (id: string) => {
    setDownloading(id);
    setActionError(null);
    try {
      const { blob, filename } = await payouts.reconciliation(id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      onError(e);
    } finally {
      setDownloading(null);
    }
  };

  const waiting = (batches ?? []).filter((b) => b.status === 'awaiting_approval');
  const rest = (batches ?? []).filter((b) => b.status !== 'awaiting_approval');

  return (
    <div className="p-6">
      <header className="mb-6 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-text">{t('admin.payouts')}</h1>
          <p className="mt-1 text-sm text-muted">
            {t('admin.payoutsBlurb')}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void refetch()}>
          <RefreshCw className="h-4 w-4" aria-hidden /> {t('admin.refresh')}
        </Button>
      </header>

      <p className="mb-5 flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2.5 text-sm text-info">
        <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <span>
          {t('admin.scopeNotice')}
        </span>
      </p>

      {error && (
        <p role="alert" className="mb-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}
      {actionError && (
        <p role="alert" className="mb-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {actionError}
        </p>
      )}
      {isLoading && <p className="text-sm text-muted">{t('admin.loadingBatches')}</p>}

      {/* --- Waiting on a second person -------------------------------- */}
      {waiting.length > 0 && (
        <section className="mb-6">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-warning">
            <ShieldCheck className="h-4 w-4" aria-hidden />
            {waiting.length === 1
              ? t('admin.awaitingOne')
              : t('admin.awaitingMany', { count: waiting.length })}
          </h2>
          <ul className="flex flex-col gap-2">
            {waiting.map((b) => (
              <motion.li
                key={b.id}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/40 bg-warning/5 p-4"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-text">
                    {b.filename ?? t('payout.batch')}
                  </p>
                  <p className="text-xs text-muted">
                    {b.itemCount.toLocaleString()} rows · {fmt(b.total)} {b.asset} ·{' '}
                    {formatDateTime(b.createdAt)}
                  </p>
                </div>
                <Button
                  size="sm"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: b.id, decision: 'approve' }, { onError })}
                >
                  <ShieldCheck className="h-4 w-4" aria-hidden /> {t('admin.approveRelease')}
                </Button>
                {/*
                  Reject records a decision; cancel abandons the batch. They are
                  different acts and the audit trail should be able to tell them
                  apart, so both are offered rather than collapsing reject into
                  cancel.
                */}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: b.id, decision: 'reject' }, { onError })}
                >
                  <Ban className="h-4 w-4" aria-hidden /> {t('admin.reject')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate(b.id, { onError })}
                >
                  {t('action.cancel')}
                </Button>
              </motion.li>
            ))}
          </ul>
        </section>
      )}

      {/* --- All batches ------------------------------------------------ */}
      {batches && batches.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">{t('p.x.batches')}</caption>
            <thead className="bg-surface-2">
              <tr>
                <Th>{t('admin.batch')}</Th>
                <Th>{t('admin.created')}</Th>
                <Th className="text-end">{t('admin.rows')}</Th>
                <Th className="text-end">{t('admin.paid')}</Th>
                <Th className="text-end">{t('admin.failed')}</Th>
                <Th className="text-end">{t('admin.total')}</Th>
                <Th>{t('admin.status')}</Th>
                <Th><span className="sr-only">{t('p.x.actions')}</span></Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rest.map((b) => (
                <tr
                  key={b.id}
                  className={cn(
                    'cursor-pointer bg-surface transition-colors hover:bg-surface-2',
                    selected === b.id && 'bg-surface-2',
                  )}
                  onClick={() => setSelected(selected === b.id ? null : b.id)}
                >
                  <td className="px-3 py-3">
                    <span className="block font-medium text-text">
                      {b.filename ?? t('payout.batch')}
                    </span>
                    <span className="block font-mono text-xs text-muted">{b.id.slice(0, 8)}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-muted">
                    {formatDateTime(b.createdAt)}
                  </td>
                  <td className="px-3 py-3 text-end tabular-nums text-muted">
                    {b.itemCount.toLocaleString()}
                  </td>
                  <td className="px-3 py-3 text-end tabular-nums text-success">
                    {b.paidCount.toLocaleString()}
                  </td>
                  <td
                    className={cn(
                      'px-3 py-3 text-end tabular-nums',
                      b.failedCount > 0 ? 'text-danger' : 'text-muted',
                    )}
                  >
                    {b.failedCount.toLocaleString()}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-end font-medium tabular-nums text-text">
                    {fmt(b.total)} {b.asset}
                  </td>
                  <td className="px-3 py-3">
                    <StatusPill status={b.status} />
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-end">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void download(b.id);
                      }}
                      disabled={downloading === b.id}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-primary transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden />
                      {downloading === b.id ? t('payout.preparing') : t('admin.reconciliation')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* --- Per-item drill-down ---------------------------------------- */}
      {selected && batch && (
        <motion.section
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-6"
        >
          <h2 className="mb-3 text-sm font-semibold text-text">
            {t('admin.batchRows', {
              name: batch.filename ?? t('admin.batch'),
              count: batch.itemCount.toLocaleString(),
            })}
          </h2>
          <div className="max-h-96 overflow-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <caption className="sr-only">{t('p.x.everyInSelected')}</caption>
              <thead className="sticky top-0 bg-surface-2">
                <tr>
                  <Th>{t('payout.row')}</Th>
                  <Th>{t('payout.recipient')}</Th>
                  <Th className="text-end">{t('p.x.amount')}</Th>
                  <Th>{t('admin.status')}</Th>
                  <Th>{t('admin.ledgerEntry')}</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {(items ?? []).map((it) => (
                  <tr key={it.id} className="bg-surface">
                    <td className="px-3 py-2 tabular-nums text-muted">{it.rowNumber}</td>
                    <td className="px-3 py-2">
                      <span className="block font-mono text-xs text-text">{it.recipient}</span>
                      {it.recipientName && (
                        <span className="block text-xs text-muted">{it.recipientName}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-end tabular-nums text-text">
                      {fmt(it.amount)}
                    </td>
                    <td className="px-3 py-2">
                      <StatusPill status={it.status} />
                      {it.error && (
                        <span className="mt-0.5 block text-xs text-danger">{it.error}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-muted">
                      {/* Every paid row names a ledger entry — that is what
                          makes the reconciliation report checkable against the
                          ledger rather than against another copy of itself. */}
                      {it.entryId ? it.entryId.slice(0, 8) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </motion.section>
      )}

      {!isLoading && batches?.length === 0 && (
        <p className="rounded-xl border border-dashed border-border p-10 text-center text-sm text-muted">
          {t('admin.noBatches')}
        </p>
      )}
    </div>
  );
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th
      scope="col"
      className={cn(
        'whitespace-nowrap px-3 py-2 text-start text-xs font-semibold text-muted',
        className,
      )}
    >
      {children}
    </th>
  );
}
