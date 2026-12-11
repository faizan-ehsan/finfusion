'use client';

import { useT } from '@/lib/i18n';

import { useParams } from 'next/navigation';
import Link from 'next/link';
import { AlertTriangle, Receipt, ShieldAlert } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { ErrorState, Ltr, RowSkeleton, Timeline, formatDateTime } from '@/components/pay/shared';
import { useRemittance } from '@/lib/use-payments-ii';
import type { TimelineStep } from '@/components/pay/shared';

/**
 * `/remit/[id]` — track a transfer (web screen 44).
 *
 * ## The stages come from the corridor, not from a constant here
 *
 * The doc's note is "corridor-specific stages", and the service returns both
 * `stages` (what this corridor does, in order) and `timeline` (what has actually
 * happened). A hard-coded four-step list in the client would be wrong for
 * cash-pickup the moment a corridor added a collection step — and wrong quietly,
 * showing a stage the transfer will never reach.
 *
 * Future stages render greyed rather than hidden, which is `Timeline`'s existing
 * behaviour and the right one: a user who can see "then it is collected" is not
 * wondering whether the money is lost.
 *
 * ## A compliance hold is explained, not just flagged
 *
 * `compliance_hold` with no reason reads as "your money is frozen and nobody
 * will say why", which is the worst message this screen can deliver. The service
 * carries `complianceReason`, so it is shown — and the tone is informational,
 * because a hold is a check running, not a rejection.
 */
export default function RemitTrackingPage() {
  const t = useT();
  const params = useParams<{ id: string }>();
  const { remittance, isLoading, error } = useRemittance(params.id);

  const fmt = (v: string) =>
    Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  /*
   * Merge what the corridor *will* do with what has happened. `stages` is the
   * script; `timeline` is the performance so far.
   */
  const steps: TimelineStep[] = remittance
    ? remittance.stages.map((stage) => {
        const event = remittance.timeline.find((t) => t.stage === stage || t.status === stage);
        return {
          status: stage.replace(/_/g, ' '),
          at: event?.at ?? null,
          reason: event?.reason ?? null,
          done: event !== undefined,
          current: event !== undefined && remittance.status === (event.status || stage),
        };
      })
    : [];

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('remit.transfer')} back="/remit" />

      {error && <ErrorState message={error} />}
      {isLoading && <RowSkeleton rows={4} />}

      {remittance && (
        <>
          <div className="rounded-xl border border-border bg-surface p-5 shadow-e1">
            <p className="text-xs uppercase tracking-wide text-muted">{t('money.theyReceive')}</p>
            <p className="mt-1 text-2xl font-bold tabular-nums text-text">
              <Ltr>
                {fmt(remittance.receiveAmount)}{' '}
                <span className="text-base font-medium text-muted">
                  {remittance.receiveAsset}
                </span>
              </Ltr>
            </p>
            <p className="mt-1 text-sm text-muted">
              {remittance.recipientName} ·{' '}
              <Ltr className="font-mono text-xs">{remittance.recipientDetail}</Ltr>
            </p>

            <dl className="mt-4 space-y-1.5 border-t border-border pt-3 text-sm">
              <Row label={t('money.youSend')} value={`${fmt(remittance.sendAmount)} ${remittance.sendAsset}`} />
              <Row label={t('money.fee')} value={`${fmt(remittance.fee)} ${remittance.sendAsset}`} />
              <Row
                label={t('remit.rate')}
                value={`1 ${remittance.sendAsset} = ${fmt(remittance.rate)} ${remittance.receiveAsset}`}
              />
              <Row label={t('remit.delivery')} value={remittance.delivery.replace(/_/g, ' ')} />
              <Row label={t('remit.started')} value={formatDateTime(remittance.createdAt)} />
              {remittance.partnerRef && <Row label={t('remit.reference')} value={remittance.partnerRef} />}
            </dl>
          </div>

          {remittance.status === 'compliance_hold' && (
            <p className="mt-4 flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2.5 text-sm text-info">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>
                <strong className="font-semibold">{t('remit.checkRunning')}</strong>{' '}
                {remittance.complianceReason ??
                  t('remit.checkRunningBody')}
              </span>
            </p>
          )}

          {remittance.failureReason !== null && (
            <p
              role="alert"
              className="mt-4 flex items-start gap-2 rounded-lg bg-danger/10 px-3 py-2.5 text-sm text-danger"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>{remittance.failureReason}</span>
            </p>
          )}

          {remittance.status === 'refunded' && (
            <p className="mt-4 rounded-lg bg-warning/10 px-3 py-2.5 text-sm text-warning">
              {t('remit.refunded')}
            </p>
          )}

          <section className="mt-6">
            <h2 className="mb-3 text-sm font-semibold text-text">{t('remit.progress')}</h2>
            <Timeline steps={steps} />
          </section>

          {remittance.deliveredAt !== null && (
            <Link href={`/receipts/${remittance.id}`} className="mt-6 block">
              <Button variant="outline" block>
                <Receipt className="h-4 w-4" aria-hidden /> {t('bills.viewReceipt')}
              </Button>
            </Link>
          )}
        </>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="text-end font-medium capitalize tabular-nums text-text">{value}</dd>
    </div>
  );
}
