'use client';

import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import type { PayoutBatch } from '@/lib/payments-ii';

/**
 * BatchProgress — a payout batch running, and what it did (screen 47).
 *
 * ## Partial failure is the normal case, not the exception
 *
 * A thousand-row batch where nine rows have a closed account is a *success* with
 * nine problems, and P04 calls out partial-failure states specifically. So this
 * component never reduces the batch to one word: paid, failed and skipped each
 * get their own count, their own colour, and their own segment of the bar. A
 * green "Completed" over nine unpaid people is the failure mode being avoided.
 *
 * ## Skipped is not failed
 *
 * A skipped row was already paid — the derived idempotency key
 * (`payout:<batchId>:<rowNumber>`, ADR-011) matched an existing entry, so the
 * engine correctly declined to pay twice. That is the safety mechanism working.
 * Colouring it as a failure would train operators to "fix" the one thing
 * standing between them and double-paying their staff.
 *
 * ## The bar is `aria-hidden`; the counts are not
 *
 * Progress is announced through a `role="status"` line in words. A screen reader
 * reading out a `<progress>` element as it ticks from 41% to 42% is noise; one
 * settled sentence per meaningful change is information.
 */
export interface BatchProgressProps {
  batch: PayoutBatch;
  className?: string;
  /** Rendered under the summary — retry / download-report actions. */
  footer?: React.ReactNode;
}

const fmt = (v: string) =>
  Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * The eight statuses the service actually has.
 *
 * `live` means the batch will move on its own, so the badge pulses and the
 * screen keeps polling. It is true for exactly the three states that resolve
 * without anyone doing anything.
 */
const STATUS: Record<
  PayoutBatch['status'],
  { key: MessageKey; tone: string; live: boolean }
> = {
  validating: { key: 'payout.statusValidating', tone: 'bg-info/10 text-info', live: true },
  invalid: { key: 'payout.statusInvalid', tone: 'bg-danger/10 text-danger', live: false },
  awaiting_approval: {
    key: 'payout.statusAwaiting',
    tone: 'bg-warning/10 text-warning',
    live: false,
  },
  queued: { key: 'payout.statusQueued', tone: 'bg-info/10 text-info', live: true },
  processing: { key: 'payout.statusProcessing', tone: 'bg-info/10 text-info', live: true },
  completed: { key: 'payout.statusCompleted', tone: 'bg-success/10 text-success', live: false },
  failed: { key: 'payout.statusFailed', tone: 'bg-danger/10 text-danger', live: false },
  cancelled: { key: 'payout.statusCancelled', tone: 'bg-surface-2 text-muted', live: false },
};

export function BatchProgress({ batch, className, footer }: BatchProgressProps) {
  const t = useT();
  const base = STATUS[batch.status];

  /*
   * There is deliberately no `completed_with_errors` status on the service — a
   * batch that paid 991 of 1,000 rows genuinely did complete, and inventing a
   * separate terminal state would mean every consumer had to handle two statuses
   * that differ only by a count they can already see.
   *
   * But `completed` in success green over nine unpaid people is the exact
   * misreading this component exists to prevent, so the *label* is derived from
   * the counts rather than taken from the status alone.
   */
  const degraded = batch.status === 'completed' && batch.failedCount > 0;
  const status = degraded
    ? { ...base, tone: 'bg-warning/10 text-warning' }
    : base;
  const statusLabel = degraded ? t('payout.statusCompletedErrors') : t(base.key);

  const total = batch.itemCount;
  const done = batch.paidCount + batch.failedCount + batch.skippedCount;
  const pct = total === 0 ? 0 : (done / total) * 100;

  const seg = (n: number) => (total === 0 ? 0 : (n / total) * 100);

  const sentence =
    total === 0
      ? t('payout.noRows')
      : status.live
        ? t('payout.progressLive', {
            done: done.toLocaleString(),
            total: total.toLocaleString(),
            paid: batch.paidCount.toLocaleString(),
            failed: batch.failedCount.toLocaleString(),
            skipped: batch.skippedCount.toLocaleString(),
          })
        : t('payout.progressDone', {
            status: statusLabel,
            total: total.toLocaleString(),
            paid: batch.paidCount.toLocaleString(),
            failed: batch.failedCount.toLocaleString(),
            skipped: batch.skippedCount.toLocaleString(),
          });

  return (
    <div
      className={cn(
        'overflow-hidden rounded-xl border border-border bg-surface shadow-e1',
        className,
      )}
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-text">
            {batch.filename ?? t('payout.batch')}
          </h2>
          <p className="mt-0.5 text-sm text-muted">
            {t('payout.batchTotal', {
              rows: total.toLocaleString(),
              amount: `${fmt(batch.total)} ${batch.asset}`,
            })}
          </p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium',
            status.tone,
            status.live && 'animate-glow-pulse',
          )}
        >
          {statusLabel}
        </span>
      </header>

      <div className="px-5 py-4">
        {/*
          A segmented bar, not a single fill: the three outcomes are different
          facts and a one-colour bar at 100% cannot distinguish "all paid" from
          "all failed".
        */}
        <div
          aria-hidden
          className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-2"
        >
          <div
            className="bg-success transition-[width] duration-500 ease-out"
            style={{ width: `${seg(batch.paidCount)}%` }}
          />
          <div
            className="bg-danger transition-[width] duration-500 ease-out"
            style={{ width: `${seg(batch.failedCount)}%` }}
          />
          <div
            className="bg-muted transition-[width] duration-500 ease-out"
            style={{ width: `${seg(batch.skippedCount)}%` }}
          />
        </div>

        <p role="status" aria-live="polite" className="sr-only">
          {sentence}
        </p>

        <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label={t('admin.paid')} value={batch.paidCount} tone="text-success" total={total} />
          <Stat label={t('admin.failed')} value={batch.failedCount} tone="text-danger" total={total} />
          <Stat
            label={t('payout.skipped')}
            value={batch.skippedCount}
            tone="text-muted"
            total={total}
            hint={t('payout.alreadyPaid')}
          />
          <div>
            <dt className="text-xs text-muted">{t('payout.paidOut')}</dt>
            <dd className="text-lg font-bold tabular-nums text-text">
              {fmt(batch.paid)}
              <span className="ms-1 text-xs font-medium text-muted">{batch.asset}</span>
            </dd>
          </div>
        </dl>

        {status.live && (
          <p className="mt-3 text-xs text-muted" aria-hidden>
            {t('payout.keepsUpdating', { percent: Math.round(pct) })}
          </p>
        )}

        {batch.failureReason !== null && (
          <p role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {batch.failureReason}
          </p>
        )}

        {batch.requiresApproval && batch.approvedBy === null && (
          <p className="mt-4 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
            {t('payout.needsApproval')}
          </p>
        )}

        {batch.rejected.length > 0 && (
          <details className="mt-4 rounded-lg border border-border">
            <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-text">
              {t('payout.rejectedRows', { count: batch.rejected.length.toLocaleString() })}
            </summary>
            <div className="max-h-64 overflow-y-auto border-t border-border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-surface-2">
                  <tr>
                    <th scope="col" className="px-3 py-2 text-start text-xs font-semibold text-muted">
                      {t('payout.row')}
                    </th>
                    <th scope="col" className="px-3 py-2 text-start text-xs font-semibold text-muted">
                      {t('payout.recipient')}
                    </th>
                    <th scope="col" className="px-3 py-2 text-start text-xs font-semibold text-muted">
                      {t('payout.column')}
                    </th>
                    <th scope="col" className="px-3 py-2 text-start text-xs font-semibold text-muted">
                      {t('payout.why')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {/*
                    `value` and `field`, not `recipient` and `amount`.
                    The validator does not know which column failed until it
                    looks, so it echoes the offending cell and names the column
                    it came from. Rendering `recipient`/`amount` here — which is
                    what this did until a live walk — produced two empty columns
                    beside every reason.
                  */}
                  {batch.rejected.map((r) => (
                    <tr key={r.rowNumber}>
                      <td className="px-3 py-2 tabular-nums text-muted">{r.rowNumber}</td>
                      <td className="px-3 py-2 font-mono text-xs text-text">{r.value}</td>
                      <td className="px-3 py-2 text-muted">{r.field}</td>
                      <td className="px-3 py-2 text-danger">{r.error}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>

      {footer && <div className="border-t border-border px-5 py-4">{footer}</div>}
    </div>
  );
}

function Stat({
  label,
  value,
  tone,
  total,
  hint,
}: {
  label: string;
  value: number;
  tone: string;
  total: number;
  hint?: string;
}) {
  return (
    <div>
      <dt className="text-xs text-muted">
        {label}
        {hint && value > 0 && <span className="ms-1 text-muted/70">· {hint}</span>}
      </dt>
      <dd className={cn('text-lg font-bold tabular-nums', value > 0 ? tone : 'text-muted')}>
        {value.toLocaleString()}
        {total > 0 && value > 0 && (
          <span className="ms-1 text-xs font-normal text-muted">
            {Math.round((value / total) * 100)}%
          </span>
        )}
      </dd>
    </div>
  );
}
