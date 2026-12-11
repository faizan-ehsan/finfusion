'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { Ban, Download, RotateCw, ShieldCheck, Wifi, WifiOff } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorState, RowSkeleton, StatusPill } from '@/components/pay/shared';
import { BatchProgress } from '@/components/payouts/batch-progress';
import {
  useDecideBatch,
  useCancelBatch,
  usePayoutBatch,
  usePayoutItems,
  useRetryBatch,
} from '@/lib/use-payments-ii';
import { useBatchSocket } from '@/lib/use-batch-socket';
import { payouts } from '@/lib/payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/payouts/[batch]` — watch a batch run and account for it (web screen 47).
 *
 * States: processing → complete (possibly partial). The doc's note is
 * "reconciliation report", which is the download at the bottom.
 *
 * ## Retry only reruns what failed, and the copy says so
 *
 * The engine keys every item on `payout:<batchId>:<rowNumber>` (ADR-011), so a
 * retry cannot pay a `paid` row twice — the derived key matches an existing
 * entry and the row is skipped. That is a strong guarantee, and it is worth
 * stating on the button, because "Retry" next to a list containing 900
 * successful payments looks alarming to anyone who does not know it.
 */
export default function BatchDetailPage() {
  const t = useT();
  const params = useParams<{ batch: string }>();
  const id = params.batch;

  const { batch, isLoading, error, refetch } = usePayoutBatch(id);
  const { items } = usePayoutItems(id);
  const { connected } = useBatchSocket(batch && isLive(batch.status) ? id : null);

  const decide = useDecideBatch();
  const retry = useRetryBatch();
  const cancel = useCancelBatch();

  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : t('error.generic'));

  const download = async () => {
    setDownloading(true);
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
      setDownloading(false);
    }
  };

  const failedItems = (items ?? []).filter((i) => i.status === 'failed');

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('payout.batch')} back="/payouts" />

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={4} />}

      {batch && (
        <>
          {isLive(batch.status) && (
            <p
              className={cn(
                'mb-3 flex items-center gap-1.5 text-xs',
                connected ? 'text-muted' : 'text-warning',
              )}
            >
              {connected ? (
                <>
                  <Wifi className="h-3.5 w-3.5" aria-hidden /> {t('payout.live')}
                </>
              ) : (
                <>
                  <WifiOff className="h-3.5 w-3.5" aria-hidden /> {t('payout.polling')}
                </>
              )}
            </p>
          )}

          <BatchProgress
            batch={batch}
            footer={
              <div className="flex flex-col gap-2">
                {batch.requiresApproval && batch.approvedBy === null && (
                  <>
                    <Button
                      block
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id, decision: 'approve' }, { onError })}
                    >
                      <ShieldCheck className="h-4 w-4" aria-hidden />
                      {decide.isPending ? t('payout.approving') : t('payout.approve')}
                    </Button>
                    {/* Reject sits beside approve, not hidden behind it: a
                        second person who can only say yes is not a control. */}
                    <Button
                      variant="outline"
                      block
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id, decision: 'reject' }, { onError })}
                    >
                      <Ban className="h-4 w-4" aria-hidden /> {t('payout.reject')}
                    </Button>
                  </>
                )}

                {batch.failedCount > 0 && !isLive(batch.status) && (
                  <Button
                    variant="outline"
                    block
                    disabled={retry.isPending}
                    onClick={() => retry.mutate(id, { onError })}
                  >
                    <RotateCw className="h-4 w-4" aria-hidden />
                    {retry.isPending
                      ? t('payout.retrying')
                      : t('payout.retry', { count: batch.failedCount.toLocaleString() })}
                  </Button>
                )}

                {!isLive(batch.status) && batch.status !== 'cancelled' && (
                  <Button variant="outline" block disabled={downloading} onClick={() => void download()}>
                    <Download className="h-4 w-4" aria-hidden />
                    {downloading ? t('payout.preparing') : t('payout.download')}
                  </Button>
                )}

                {(batch.status === 'awaiting_approval' || batch.status === 'validating') && (
                  <Button
                    variant="ghost"
                    block
                    onClick={() => setConfirmCancel(true)}
                    disabled={cancel.isPending}
                  >
                    <Ban className="h-4 w-4" aria-hidden /> {t('payout.cancel')}
                  </Button>
                )}
              </div>
            }
          />

          {actionError && (
            <p role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {actionError}
            </p>
          )}

          {failedItems.length > 0 && (
            <section className="mt-6">
              <h2 className="mb-3 text-sm font-semibold text-text">
                {t('payout.didNotGo', { count: failedItems.length.toLocaleString() })}
              </h2>
              <div className="overflow-x-auto rounded-xl border border-border">
                <table className="w-full text-sm">
                  <caption className="sr-only">{t('p.x.failedInBatch')}</caption>
                  <thead className="bg-surface-2">
                    <tr>
                      <Th>{t('payout.row')}</Th>
                      <Th>{t('payout.recipient')}</Th>
                      <Th className="text-end">{t('p.x.amount')}</Th>
                      <Th>{t('payout.why')}</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {failedItems.map((it) => (
                      <tr key={it.id} className="bg-surface">
                        <td className="px-3 py-2 tabular-nums text-muted">{it.rowNumber}</td>
                        <td className="px-3 py-2">
                          <span className="block font-mono text-xs text-text">{it.recipient}</span>
                          {it.recipientName && (
                            <span className="block text-xs text-muted">{it.recipientName}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-end tabular-nums text-text">
                          {Number(it.amount).toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td className="px-3 py-2 text-danger">
                          {it.error ?? t('p.x.unknownError')}
                          {it.attempts > 1 && (
                            <span className="block text-xs text-muted">
                              {t('p.x.attempts', { count: it.attempts })}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {items && items.length > 0 && (
            <section className="mt-6">
              <h2 className="mb-3 text-sm font-semibold text-text">{t('payout.allRows')}</h2>
              <div className="max-h-[28rem] overflow-auto rounded-xl border border-border">
                <table className="w-full text-sm">
                  <caption className="sr-only">{t('p.x.everyInBatch')}</caption>
                  <thead className="sticky top-0 bg-surface-2">
                    <tr>
                      <Th>{t('payout.row')}</Th>
                      <Th>{t('payout.recipient')}</Th>
                      <Th className="text-end">{t('p.x.amount')}</Th>
                      <Th>{t('p.x.status')}</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {items.map((it) => (
                      <tr key={it.id} className="bg-surface">
                        <td className="px-3 py-2 tabular-nums text-muted">{it.rowNumber}</td>
                        <td className="px-3 py-2 font-mono text-xs text-text">{it.recipient}</td>
                        <td className="px-3 py-2 text-end tabular-nums text-text">
                          {Number(it.amount).toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td className="px-3 py-2">
                          <StatusPill status={it.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmCancel}
        title={t('payout.cancelTitle')}
        description={t('payout.cancelBody')}
        confirmLabel={t('payout.cancel')}
        cancelLabel={t('payout.keepIt')}
        tone="danger"
        onConfirm={() => {
          cancel.mutate(id, { onError });
          setConfirmCancel(false);
        }}
        onCancel={() => setConfirmCancel(false)}
      />
    </div>
  );
}

/** Statuses that move on their own — the socket and the polling floor apply. */
function isLive(status: string): boolean {
  return status === 'validating' || status === 'queued' || status === 'processing';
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
