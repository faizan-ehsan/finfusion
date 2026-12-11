'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Bell, Ban, Check } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Button } from '@/components/ui/button';
import {
  Amount,
  ErrorState,
  RowSkeleton,
  StatusPill,
  formatDateTime,
} from '@/components/pay/shared';
import { useQueryClient } from '@tanstack/react-query';
import { payments, type RequestItem } from '@/lib/payments';
import { invalidateAfterPayment } from '@/lib/use-payments';
import { useAuth } from '@/stores/auth';
import { ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';

/**
 * `/request/[id]` — track a request or split (web screen 28).
 *
 * Shows who has paid and who has not, because the useful question about a split
 * is never "what is its status" but "who still owes me?".
 */
export default function RequestDetailPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const [request, setRequest] = useState<RequestItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stepUpNeeded, setStepUpNeeded] = useState(false);
  const viewerId = useAuth((s) => s.userId);
  const qc = useQueryClient();

  const load = useCallback(() => {
    payments
      .requestOne(id)
      .then(setRequest)
      .catch(() => setError(t('p.rq.notFound')));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` only shapes the message
  }, [id]);

  useEffect(load, [load]);

  const act = async (action: 'remind' | 'cancel' | 'pay' | 'decline') => {
    setBusy(action);
    setNotice(null);
    setError(null);
    try {
      if (action === 'remind') {
        await payments.remindRequest(id);
        setNotice(t('p.rq.reminded'));
      } else if (action === 'cancel') {
        await payments.cancelRequest(id);
        setNotice(t('p.rq.cancelled'));
      } else if (action === 'decline') {
        await payments.declineRequest(id);
        setNotice(t('p.rq.declined'));
      } else {
        await payments.payRequest(id);
        setNotice(t('p.rq.paid'));
        // Paying a request moves money, so the balance and the feed are both
        // stale now — not just this screen.
        invalidateAfterPayment(qc);
      }
      load();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'step_up_required') {
        setStepUpNeeded(true);
      } else {
        setError(e instanceof ApiError && e.status < 500 ? e.message : t('p.rq.failed'));
      }
    } finally {
      setBusy(null);
    }
  };

  if (error && !request) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('p.rq.title')} back="/activity" />
        <ErrorState message={error} />
      </div>
    );
  }

  if (!request) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('p.rq.title')} back="/activity" />
        <RowSkeleton rows={4} />
      </div>
    );
  }

  const items = request.items ?? [];
  const paid = items.filter((i) => /paid|settled/i.test(i.status)).length;
  const open = request.status === 'pending' || request.status === 'partial';
  const isRequester = viewerId !== null && viewerId === request.requesterUserId;
  // The viewer's own line in a split, which is what they would be paying. Only
  // an unsettled one offers a button — nobody should be able to pay twice.
  const myShare = items.find(
    (i) => i.payeeUserId === viewerId && !/paid|settled|declined|cancelled/i.test(i.status),
  );

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.rq.title')} back="/activity" />

      <div className="animate-fade-up space-y-6">
        <div className="rounded-xl border border-border bg-surface p-6 text-center">
          <Amount value={request.total} asset={request.asset} size="hero" />
          <div className="mt-3 flex justify-center">
            <StatusPill status={request.status} />
          </div>
          {request.note && <p className="mt-3 text-sm">“{request.note}”</p>}
          <p className="mt-2 text-xs text-muted">
            {t('p.rq.asked', { when: formatDateTime(request.createdAt) })}
            {request.expiresAt && ` · ${t('p.rq.expires', { when: formatDateTime(request.expiresAt) })}`}
          </p>
        </div>

        {items.length > 0 && (
          <section>
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
                {t('p.rq.owes')}
              </h2>
              <p className="text-sm text-muted" aria-live="polite">
                {t('p.rq.paidOf', { paid, total: items.length })}
              </p>
            </div>

            {/* A progress bar rather than a bare count: a split's whole story is
                "how close am I to being made whole?". */}
            <div
              className="mb-4 h-2 overflow-hidden rounded-full bg-surface-2"
              role="progressbar"
              aria-valuenow={paid}
              aria-valuemin={0}
              aria-valuemax={items.length}
              aria-label={t('p.rq.progress')}
            >
              <div
                className="h-full rounded-full bg-success transition-[width] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)]"
                style={{ width: `${(paid / items.length) * 100}%` }}
              />
            </div>

            <ul className="divide-y divide-border rounded-xl border border-border">
              {items.map((i) => {
                const settled = /paid|settled/i.test(i.status);
                return (
                  <li key={i.id} className="flex items-center gap-3 p-3.5">
                    <span
                      className={
                        settled
                          ? 'grid h-9 w-9 place-items-center rounded-full bg-success/12 text-success'
                          : 'grid h-9 w-9 place-items-center rounded-full bg-surface-2 text-muted'
                      }
                    >
                      {settled ? <Check className="h-4 w-4" aria-hidden /> : null}
                    </span>
                    {/* `payeeName` is null when the handle resolved to nobody —
                        a request sent to an email that has no account yet. */}
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {i.payeeName ?? t('p.rq.awaiting')}
                    </span>
                    <Amount value={i.amount} asset={request.asset} size="sm" />
                    {!settled && <StatusPill status={i.status} />}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {notice && (
          <p role="status" className="rounded-lg bg-success/10 p-3 text-center text-sm text-success">
            {notice}
          </p>
        )}
        {error && <ErrorState message={error} />}

        {stepUpNeeded && (
          <StepUpDialog
            reason={t('p.send.stepUp', { name: request.requesterName ?? t('p.rq.someone') })}
            onVerified={() => setStepUpNeeded(false)}
            onCancel={() => setStepUpNeeded(false)}
          />
        )}

        {/*
          Who is looking decides what they can do. The requester chases; the
          person being asked pays or declines.

          This screen previously showed "Send a reminder" and "Cancel" to
          everyone, which meant a request could be *received* but never paid —
          `payRequest` and `declineRequest` existed in the API client and were
          wired to nothing at all.
        */}
        {open &&
          (isRequester ? (
            <div className="flex gap-3">
              <Button
                variant="outline"
                block
                loading={busy === 'remind'}
                onClick={() => void act('remind')}
              >
                <Bell className="h-4 w-4" aria-hidden /> {t('p.rq.remind')}
              </Button>
              <Button
                variant="ghost"
                block
                loading={busy === 'cancel'}
                onClick={() => void act('cancel')}
              >
                <Ban className="h-4 w-4" aria-hidden /> {t('p.rq.cancel')}
              </Button>
            </div>
          ) : (
            myShare && (
              <div className="flex gap-3">
                <Button block size="lg" loading={busy === 'pay'} onClick={() => void act('pay')}>
                  <Check className="h-4 w-4" aria-hidden /> {t('p.rq.pay', { amount: myShare.amount, asset: request.asset })}
                </Button>
                <Button
                  variant="ghost"
                  block
                  loading={busy === 'decline'}
                  onClick={() => void act('decline')}
                >
                  <Ban className="h-4 w-4" aria-hidden /> {t('p.rq.decline')}
                </Button>
              </div>
            )
          ))}
      </div>
    </div>
  );
}
