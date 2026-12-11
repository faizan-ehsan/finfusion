'use client';

import { useT } from '@/lib/i18n';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { AlertTriangle, Layers, ShieldCheck } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { EmptyState, ErrorState, RowSkeleton, StatusPill, formatDateTime } from '@/components/pay/shared';
import { CsvUploader } from '@/components/payouts/csv-uploader';
import { useCreateBatch, usePayoutBatches } from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import type { RejectedDetail } from '@/lib/payments-ii';

/**
 * `/payouts` — pay many people at once (web screen 46).
 *
 * States, as the doc names them: uploading → validating (with errors) →
 * confirming → processing.
 *
 * ## A 422 and a 201-with-rejections are different outcomes and look different
 *
 * `POST /payouts/batches/csv` answers **201 with a `rejected` array** when some
 * rows were unusable and the rest are queued, and **422 with the same per-row
 * detail** when nothing could be paid and no batch was created. Collapsing them
 * into one error banner would tell a user their payroll failed when 980 of 1,000
 * payments are in flight — or, worse, tell them it worked when nothing was
 * created.
 *
 * So the 422 renders as a blocking table of reasons, and the 201 navigates to
 * the batch with the rejections carried through and shown there.
 *
 * ## The client re-serialises the CSV rather than forwarding the file
 *
 * `CsvUploader` parses for the preview and the column mapping; this screen sends
 * the CSV text plus the mapping. **The server re-parses and re-validates from
 * scratch** — the browser's parse is a convenience and never a trust boundary,
 * which is why the mapping is sent as data rather than the rows being sent
 * pre-interpreted.
 */
export default function PayoutsPage() {
  const t = useT();
  const router = useRouter();
  const { batches, isLoading, error, refetch } = usePayoutBatches();
  const create = useCreateBatch();

  const [rejected, setRejected] = useState<RejectedDetail[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [requireApproval, setRequireApproval] = useState(true);

  const upload = ({
    file,
    rows,
    header,
    mapping,
  }: {
    file: File;
    rows: string[][];
    header: string[];
    mapping: { recipient: number; amount: number; name: number | null };
  }) => {
    setRejected(null);
    setFailure(null);

    /*
     * Rebuild the CSV from the parsed rows rather than sending `file.text()`.
     * The parse already normalised quoting, CRLF and the BOM, so re-serialising
     * hands the server exactly what the user was shown in the preview — no
     * chance of the preview and the upload disagreeing about where a column
     * starts.
     */
    const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const csv = [header, ...rows].map((r) => r.map(quote).join(',')).join('\r\n');

    create.mutate(
      {
        csv,
        asset: 'PKR',
        filename: file.name,
        requireApproval,
        mapping: {
          recipient: header[mapping.recipient],
          amount: header[mapping.amount],
          ...(mapping.name !== null ? { name: header[mapping.name] } : {}),
        },
      },
      {
        onSuccess: (batch) => {
          // Some rows may have been rejected and the rest queued — that is a
          // success with caveats, and the batch screen shows both.
          router.push(`/payouts/${batch.id}`);
        },
        onError: (e) => {
          if (e instanceof ApiError && Array.isArray(e.details) && e.details.length > 0) {
            setRejected(e.details);
            setFailure(e.message);
          } else {
            setFailure(
              e instanceof ApiError ? e.message : t('payout.uploadFailed'),
            );
          }
        },
      },
    );
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('payout.title')} />

      <section className="mb-6">
        <h2 className="mb-2 text-sm font-semibold text-text">{t('payout.upload')}</h2>
        <p className="mb-3 text-xs text-muted">
          {t('payout.uploadHint', { max: (10000).toLocaleString() })}
        </p>

        <CsvUploader onReady={upload} maxRows={10_000} disabled={create.isPending} />

        <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm text-text">
          <input
            type="checkbox"
            checked={requireApproval}
            onChange={(e) => setRequireApproval(e.target.checked)}
            className="mt-0.5 size-4 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
          />
          <span>
            <span className="flex items-center gap-1.5 font-medium">
              <ShieldCheck className="h-4 w-4 text-primary" aria-hidden />
              {t('payout.requireApproval')}
            </span>
            <span className="block text-xs text-muted">
              {t('payout.requireApprovalHint')}
            </span>
          </span>
        </label>

        {create.isPending && (
          <p className="mt-3 text-sm text-muted" role="status">
            {t('payout.checkingRows')}
          </p>
        )}

        {failure && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-danger/30 bg-danger/10 p-4 animate-scale-in"
          >
            <p className="flex items-start gap-2 text-sm font-semibold text-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              {failure}
            </p>

            {rejected && (
              <>
                <p className="mt-2 text-xs text-danger/90">
                  {t('payout.nothingPaid')}
                </p>
                <div className="mt-3 max-h-64 overflow-y-auto rounded-lg border border-danger/20 bg-surface">
                  <table className="w-full text-sm">
                    <caption className="sr-only">{t('p.x.failedRows')}</caption>
                    <thead className="sticky top-0 bg-surface-2">
                      <tr>
                        <th scope="col" className="px-3 py-2 text-start text-xs font-semibold text-muted">
                          {t('payout.row')}
                        </th>
                        <th scope="col" className="px-3 py-2 text-start text-xs font-semibold text-muted">
                          {t('payout.value')}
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
                        The 422 shape — `{ row, value, field, issue }` — which is
                        similar to `RejectedRow` and deliberately not the same:
                        one is a property of a batch that exists, this is a
                        validation error that created nothing. Rendering
                        `recipient`/`amount` here, which is what this did until a
                        live walk, produced two empty columns beside every reason.
                      */}
                      {rejected.map((r, i) => (
                        <tr key={`${r.row ?? i}-${r.field ?? ''}`}>
                          <td className="px-3 py-2 tabular-nums text-muted">{r.row ?? '—'}</td>
                          <td className="px-3 py-2 font-mono text-xs text-text">{r.value ?? '—'}</td>
                          <td className="px-3 py-2 text-muted">{r.field ?? '—'}</td>
                          <td className="px-3 py-2 text-danger">{r.issue}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </section>

      <h2 className="mb-3 text-sm font-semibold text-text">{t('payout.yourBatches')}</h2>

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={3} />}

      {batches?.length === 0 && (
        <EmptyState
          icon={Layers}
          title={t('payout.noBatches')}
          body={t('payout.noBatchesBody')}
        />
      )}

      {batches && batches.length > 0 && (
        <ul className="flex flex-col gap-3">
          {batches.map((b, i) => (
            <li key={b.id}>
              <Link
                href={`/payouts/${b.id}`}
                className="block rounded-xl border border-border bg-surface p-4 shadow-e1 transition-[transform,box-shadow] duration-200 animate-fade-up hover:-translate-y-0.5 hover:shadow-e2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-text">
                      {b.filename ?? t('payout.batch')}
                    </p>
                    <p className="text-xs text-muted">
                      {b.itemCount.toLocaleString()} rows · {formatDateTime(b.createdAt)}
                    </p>
                  </div>
                  <StatusPill status={b.status} />
                </div>

                <div className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-border pt-3 text-xs">
                  <span className="text-success">
                    {b.paidCount.toLocaleString()} paid
                  </span>
                  {b.failedCount > 0 && (
                    <span className="text-danger">{b.failedCount.toLocaleString()} failed</span>
                  )}
                  {b.skippedCount > 0 && (
                    <span className="text-muted">
                      {b.skippedCount.toLocaleString()} already paid
                    </span>
                  )}
                  <span className="ms-auto font-semibold tabular-nums text-text">
                    {Number(b.total).toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}{' '}
                    {b.asset}
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
