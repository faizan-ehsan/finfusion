'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Printer, ShieldCheck, Undo2 } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Refund } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { RowSkeleton, Timeline, type TimelineStep } from '@/components/pay/shared';
import { RefundDialog } from '@/components/merchant/refund-dialog';
import { ApiErrorNotice, CopyButton, DataTable, DateText, DefinitionList, Money, Mono, Notice, Panel, PortalPage, StatusBadge, useFmt, type Column } from '@/components/merchant/ui';

/**
 * Screen #6 — one payment: what the customer paid and what the business keeps
 * (fee, reserve, net), how it was paid, who paid, where it is in settlement,
 * its refunds — and refunding it, in full or part.
 *
 * The receipt section prints on its own (`print:` styles hide the portal
 * around it), so "print a receipt" needs no second page to drift from this one.
 */
export default function PaymentDetailPage() {
  const t = useT();
  const f = useFmt();
  const { id: paymentId } = useParams<{ id: string }>();
  const { can, merchant } = useM();
  const q = useMQ(['payment', paymentId], (m, mode) => merchantApi.payment(m, mode, paymentId));
  const [refunding, setRefunding] = useState(false);
  const [done, setDone] = useState<Refund | null>(null);
  const p = q.data;

  const refundColumns: Array<Column<Refund>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (r) => <Money value={r.amount} asset={p?.asset ?? ''} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (r) => <StatusBadge status={r.status} /> },
    { key: 'fee', header: t('m.refund.feeBack'), cell: (r) => <Money value={r.feeReturned} asset={p?.asset ?? ''} />, hideBelow: 'sm' },
    { key: 'reason', header: t('m.refund.reason'), cell: (r) => <bdi>{r.reason ?? '—'}</bdi>, hideBelow: 'md' },
    { key: 'date', header: t('m.common.date'), cell: (r) => <DateText iso={r.createdAt} time />, align: 'end' },
  ];

  const steps: TimelineStep[] = p
    ? [
        { status: t('m.payment.tl.created'), at: p.createdAt, done: true },
        ...(p.status === 'failed'
          ? [{ status: t('m.payment.tl.failed'), at: null, done: true, reason: p.failure?.message ?? null }]
          : [
              { status: t('m.payment.tl.succeeded'), at: p.succeededAt, done: Boolean(p.succeededAt) },
              { status: t('m.payment.tl.settles'), at: p.settledAt ?? p.settleAfter, done: Boolean(p.settledAt), current: Boolean(p.succeededAt) && !p.settledAt },
              { status: t('m.payment.tl.reserve'), at: p.reserveReleasedAt ?? p.reserveReleaseAfter, done: Boolean(p.reserveReleasedAt) },
            ]),
      ]
    : [];

  return (
    <PortalPage
      title={p ? t('m.payment.title', { amount: p.amount, asset: p.asset }) : t('m.payment.titleLoading')}
      badge={p && <StatusBadge status={p.status} />}
      back={{ href: '/m/payments', label: t('m.common.backTo', { page: t('m.payments.title') }) }}
      perm="payments:read"
      actions={
        p && (
          <>
            <Button size="sm" variant="outline" onClick={() => window.print()}>
              <Printer className="h-4 w-4" aria-hidden />
              {t('m.payment.print')}
            </Button>
            {can('payments:refund') && p.status === 'succeeded' && Number(p.refundable) > 0 && (
              <Button size="sm" variant="destructive" onClick={() => setRefunding(true)}>
                <Undo2 className="h-4 w-4" aria-hidden />
                {t('m.payment.refund')}
              </Button>
            )}
          </>
        )
      }
    >
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !p ? (
        <RowSkeleton rows={6} />
      ) : (
        <>
          {done && (
            <Notice tone="success" title={t('m.refund.done', { amount: done.amount, asset: p.asset })}>
              {t('m.refund.doneBody')}
            </Notice>
          )}
          {p.failure && (
            <Notice tone="danger" title={t('m.payment.failedTitle')}>
              <bdi>{p.failure.message}</bdi> (<Mono>{p.failure.code}</Mono>)
            </Notice>
          )}
          <div className="grid gap-6 lg:grid-cols-3">
            <Panel title={t('m.payment.money')} className="lg:col-span-2" id="receipt">
              <dl className="divide-y divide-border text-sm">
                {[
                  [t('m.payment.charged'), p.amount, true],
                  [t('m.common.fee'), p.fee, false],
                  [t('m.payment.reserveHeld'), p.reserve, false],
                  [t('m.payment.netToYou'), p.net, true],
                  [t('m.payment.refundedSoFar'), p.refunded, false],
                  [t('m.payment.disputed'), p.disputed, false],
                  [t('m.payment.refundable'), p.refundable, false],
                ].map(([label, value, strong]) => (
                  <div key={label as string} className="flex items-center justify-between gap-4 py-2.5">
                    <dt className={strong ? 'font-medium' : 'text-muted'}>{label}</dt>
                    <dd>
                      <Money value={value as string} asset={p.asset} strong={strong as boolean} />
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-xs text-muted">{t('m.payment.pricing', { days: f.number(p.settlementDaySeconds) })}</p>
            </Panel>
            <Panel title={t('m.payment.timeline')}>
              <Timeline steps={steps} />
            </Panel>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Panel title={t('m.payment.how')}>
              <DefinitionList
                items={[
                  { label: t('m.common.method'), value: p.card ? `${p.card.scheme.toUpperCase()} •••• ${p.card.last4}` : t(`m.method.${p.method}` as MessageKey) },
                  {
                    label: t('m.payment.threeDs'),
                    value: p.card?.threeDs ? (
                      <span className="inline-flex items-center gap-1 text-success">
                        <ShieldCheck className="h-4 w-4" aria-hidden />
                        {t('m.payment.threeDsYes')}
                      </span>
                    ) : (
                      t('m.payment.threeDsNo')
                    ),
                    hidden: !p.card,
                  },
                  { label: t('m.common.source'), value: t(`m.source.${p.source}` as MessageKey) },
                  { label: t('m.payment.initiatedBy'), value: p.initiatedBy === 'merchant' ? t('m.payment.byMerchant') : t('m.payment.byCustomer') },
                  { label: t('m.common.reference'), value: p.orderReference ? <bdi>{p.orderReference}</bdi> : '—' },
                  { label: t('m.common.description'), value: p.description ? <bdi>{p.description}</bdi> : '—' },
                  {
                    label: t('m.common.id'),
                    value: (
                      <span className="inline-flex items-center gap-1">
                        <Mono>{p.id}</Mono>
                        <CopyButton value={p.id} label={t('m.common.id')} />
                      </span>
                    ),
                  },
                  { label: t('m.common.created'), value: <DateText iso={p.createdAt} time /> },
                ]}
              />
            </Panel>
            <Panel title={t('m.common.customer')}>
              {p.customer ? (
                <DefinitionList
                  items={[
                    { label: t('m.common.name'), value: p.customer.name ? <bdi>{p.customer.name}</bdi> : '—' },
                    { label: t('m.common.email'), value: p.customer.email ? <bdi dir="ltr">{p.customer.email}</bdi> : '—' },
                    { label: t('m.payment.finfusionUser'), value: p.customer.finfusionAccount ? t('m.common.yes') : t('m.common.no') },
                  ]}
                />
              ) : (
                <p className="text-sm text-muted">{t('m.payment.noCustomer')}</p>
              )}
              <div className="mt-4 flex flex-wrap gap-3 text-sm">
                {p.customer && can('customers:read') && (
                  <Link href={`/m/customers?c=${p.customer.id}`} className="font-medium text-primary hover:underline">
                    {t('m.payment.openCustomer')}
                  </Link>
                )}
                {p.orderId && (
                  <Link href={`/m/orders?o=${p.orderId}`} className="font-medium text-primary hover:underline">
                    {t('m.payment.openOrder')}
                  </Link>
                )}
              </div>
              {Object.keys(p.metadata).length > 0 && (
                <div className="mt-4">
                  <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-muted">{t('m.payment.metadata')}</h3>
                  <dl className="space-y-1 text-sm">
                    {Object.entries(p.metadata).map(([k, v]) => (
                      <div key={k} className="flex gap-2">
                        <dt>
                          <Mono>{k}</Mono>
                        </dt>
                        <dd className="text-muted">
                          <bdi>{v}</bdi>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            </Panel>
          </div>

          <Panel title={t('m.payment.refunds')}>
            <DataTable caption={t('m.payment.refunds')} columns={refundColumns} rows={p.refunds} rowKey={(r) => r.id} empty={<p className="text-sm text-muted">{t('m.payment.noRefunds')}</p>} />
          </Panel>
          <p className="hidden text-xs print:block">
            {merchant?.displayName} · {merchant?.supportEmail}
          </p>
        </>
      )}
      <RefundDialog
        payment={p ?? null}
        open={refunding}
        onClose={() => setRefunding(false)}
        onDone={(r) => {
          setRefunding(false);
          setDone(r);
          void q.refetch();
        }}
      />
    </PortalPage>
  );
}
