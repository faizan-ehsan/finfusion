'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, BadgeCheck, CreditCard, FileText, Link2, Percent, QrCode, Receipt, ShieldAlert, Undo2, Wallet } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Payment } from '@/lib/merchant-api';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { BarChart, SplitBar } from '@/components/merchant/charts';
import { ApiErrorNotice, DataTable, DateText, Kpi, KpiGrid, LinkButton, Money, Notice, Panel, PortalPage, SelectFilter, StatusBadge, Tabs, useFmt, type Column } from '@/components/merchant/ui';

/**
 * Screen #2 — the business at a glance: what came in, how much of it
 * succeeded, what is on its way to the balance, what is disputed, and the last
 * few payments. Everything here links to the screen that explains it.
 */
export default function DashboardPage() {
  const t = useT();
  const f = useFmt();
  const { merchant, can, mode } = useM();
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const overview = useMQ(['overview', days], (m, md) => merchantApi.overview(m, md, Number(days) as 7 | 30 | 90), { enabled: can('payments:read') });
  const balance = useMQ(['balance'], (m, md) => merchantApi.balance(m, md), { enabled: can('finance:read') });
  const disputes = useMQ(['disputes', 'summary'], (m, md) => merchantApi.disputeSummary(m, md), { enabled: can('disputes:read') });

  const currencies = overview.data?.currencies ?? [];
  const [asset, setAsset] = useState<string | null>(null);
  const current = currencies.find((c) => c.asset === asset) ?? currencies.find((c) => c.asset === merchant?.defaultAsset) ?? currencies[0];
  const money = balance.data?.balances.find((b) => b.asset === (current?.asset ?? merchant?.defaultAsset)) ?? balance.data?.balances[0];
  const dispute = disputes.data?.data.find((d) => d.asset === (current?.asset ?? merchant?.defaultAsset)) ?? disputes.data?.data[0];

  const bars = useMemo(
    () => (current?.series ?? []).map((d) => ({ label: f.day(d.date), value: Number(d.tpv), display: `${d.tpv} ${current?.asset ?? ''}` })),
    [current, f],
  );

  const columns: Array<Column<Payment>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (p) => <Money value={p.amount} asset={p.asset} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (p) => <StatusBadge status={p.status} /> },
    { key: 'method', header: t('m.common.method'), cell: (p) => (p.card ? `${t('m.method.card')} •••• ${p.card.last4}` : t(`m.method.${p.method}` as MessageKey)), hideBelow: 'sm' },
    { key: 'source', header: t('m.common.source'), cell: (p) => t(`m.source.${p.source}` as MessageKey), hideBelow: 'md' },
    { key: 'date', header: t('m.common.date'), cell: (p) => <DateText iso={p.createdAt} relative />, align: 'end' },
  ];

  if (!merchant) return null;
  const verified = merchant.kyb.status === 'approved';

  return (
    <PortalPage
      title={t('m.home.title', { name: merchant.displayName })}
      description={mode === 'test' ? t('m.home.subtitleTest') : t('m.home.subtitleLive')}
      actions={
        <>
          {can('checkout:manage') && (
            <LinkButton href="/m/checkout/links" variant="outline">
                <Link2 className="h-4 w-4" aria-hidden />
                {t('m.home.newLink')}
              </LinkButton>
          )}
          {can('invoices:write') && (
            <LinkButton href="/m/invoices/new" variant="outline">
                <FileText className="h-4 w-4" aria-hidden />
                {t('m.home.newInvoice')}
              </LinkButton>
          )}
          {can('pos:operate') && (
            <LinkButton href="/m/pos">
                <QrCode className="h-4 w-4" aria-hidden />
                {t('m.home.openPos')}
              </LinkButton>
          )}
        </>
      }
    >
      {!verified && (
        <Notice
          tone={merchant.kyb.status === 'rejected' || merchant.kyb.status === 'more_info' ? 'warning' : 'info'}
          title={t(`m.home.kyb.${merchant.kyb.status}` as MessageKey)}
          action={
            <LinkButton href="/m/onboard" variant="outline">
                {merchant.kyb.status === 'in_review' ? t('m.home.kyb.view') : t('m.home.kyb.continue')}
              </LinkButton>
          }
        >
          {t('m.home.kyb.body')}
        </Notice>
      )}

      {can('payments:read') && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <Tabs
            label={t('m.home.period')}
            value={days}
            onChange={setDays}
            tabs={[
              { id: '7', label: t('m.home.days', { count: 7 }) },
              { id: '30', label: t('m.home.days', { count: 30 }) },
              { id: '90', label: t('m.home.days', { count: 90 }) },
            ]}
          />
          {currencies.length > 1 && (
            <SelectFilter label={t('m.common.currency')} value={current?.asset ?? ''} onChange={setAsset} options={currencies.map((c) => ({ value: c.asset, label: c.asset }))} />
          )}
        </div>
      )}

      {can('payments:read') &&
        (overview.error ? (
          <ApiErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
        ) : overview.isLoading ? (
          <RowSkeleton rows={3} />
        ) : !current ? (
          <EmptyState
            icon={CreditCard}
            title={t('m.home.emptyTitle')}
            body={mode === 'test' ? t('m.home.emptyBodyTest') : t('m.home.emptyBodyLive')}
            action={
              mode === 'test' && can('developers:manage') ? (
                <LinkButton href="/m/developers/sandbox">{t('m.home.trySandbox')}</LinkButton>
              ) : undefined
            }
          />
        ) : (
          <>
            <KpiGrid>
              <Kpi label={t('m.home.volume')} icon={Receipt} value={<Money value={current.tpv} asset={current.asset} strong />} hint={t('m.home.payments', { count: current.payments })} />
              <Kpi
                label={t('m.home.successRate')}
                icon={Percent}
                tone={current.successRate !== null && current.successRate < 80 ? 'warning' : 'success'}
                value={current.successRate === null ? '—' : <bdi dir="ltr">{f.number(current.successRate)}%</bdi>}
                hint={t('m.home.failed', { count: current.failed })}
              />
              <Kpi label={t('m.home.net')} icon={Wallet} value={<Money value={current.net} asset={current.asset} strong />} hint={<>{t('m.home.fees')} <Money value={current.fees} asset={current.asset} /></>} />
              <Kpi
                label={t('m.home.refunded')}
                icon={Undo2}
                value={<Money value={current.refunded} asset={current.asset} strong />}
                hint={current.averageTicket ? <>{t('m.home.avgTicket')} <Money value={current.averageTicket} asset={current.asset} /></> : null}
              />
            </KpiGrid>

            <div className="grid gap-6 lg:grid-cols-3">
              <Panel title={t('m.home.chartTitle')} description={t('m.home.chartBody', { from: f.day(overview.data!.from), to: f.day(overview.data!.to) })} className="lg:col-span-2">
                <BarChart bars={bars} caption={t('m.home.chartCaption', { asset: current.asset })} labelHeader={t('m.common.date')} valueHeader={t('m.home.volume')} />
              </Panel>
              <Panel title={t('m.home.mix')}>
                <div className="space-y-6">
                  <div>
                    <h3 className="mb-2 text-sm font-medium">{t('m.home.byMethod')}</h3>
                    <SplitBar label={t('m.home.byMethod')} parts={current.byMethod.map((x) => ({ label: t(`m.method.${x.method}` as MessageKey), value: Number(x.tpv), display: `${x.tpv} ${current.asset}` }))} />
                  </div>
                  <div>
                    <h3 className="mb-2 text-sm font-medium">{t('m.home.bySource')}</h3>
                    <SplitBar label={t('m.home.bySource')} parts={current.bySource.map((x) => ({ label: t(`m.source.${x.source}` as MessageKey), value: Number(x.tpv), display: `${x.tpv} ${current.asset}` }))} />
                  </div>
                  <p className="text-sm text-muted">{t('m.home.newCustomers', { count: overview.data!.newCustomers })}</p>
                </div>
              </Panel>
            </div>
          </>
        ))}

      <div className="grid gap-6 lg:grid-cols-2">
        {can('finance:read') && (
          <Panel
            title={t('m.home.balanceTitle')}
            actions={
              <Link href="/m/balance" className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
                {t('m.home.open')}
                <ArrowUpRight className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
              </Link>
            }
          >
            {balance.error ? (
              <ApiErrorNotice error={balance.error} onRetry={() => void balance.refetch()} />
            ) : !money ? (
              <p className="text-sm text-muted">{balance.isLoading ? t('state.loading') : t('m.home.balanceEmpty')}</p>
            ) : (
              <dl className="grid grid-cols-2 gap-4">
                <div>
                  <dt className="text-xs text-muted">{t('m.balance.available')}</dt>
                  <dd className="mt-1 text-lg font-semibold">
                    <Money value={money.available} asset={money.asset} strong />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">{t('m.balance.pending')}</dt>
                  <dd className="mt-1 text-lg font-semibold">
                    <Money value={money.pending} asset={money.asset} />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">{t('m.balance.reserve')}</dt>
                  <dd className="mt-1">
                    <Money value={money.reserve} asset={money.asset} />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">{t('m.balance.nextRun')}</dt>
                  <dd className="mt-1 text-sm">
                    <DateText iso={balance.data?.nextRunAt} time />
                  </dd>
                </div>
              </dl>
            )}
          </Panel>
        )}
        {can('disputes:read') && (
          <Panel
            title={t('m.home.disputesTitle')}
            actions={
              <Link href="/m/disputes" className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
                {t('m.home.open')}
                <ArrowUpRight className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
              </Link>
            }
          >
            {disputes.error ? (
              <ApiErrorNotice error={disputes.error} onRetry={() => void disputes.refetch()} />
            ) : !dispute || dispute.active === 0 ? (
              <p className="flex items-center gap-2 text-sm text-muted">
                <BadgeCheck className="h-4 w-4 text-success" aria-hidden />
                {disputes.isLoading ? t('state.loading') : t('m.home.noDisputes')}
              </p>
            ) : (
              <dl className="grid grid-cols-3 gap-4">
                <div>
                  <dt className="text-xs text-muted">{t('m.disputes.active')}</dt>
                  <dd className="mt-1 flex items-center gap-1.5 text-lg font-semibold">
                    <ShieldAlert className="h-4 w-4 text-warning" aria-hidden />
                    <bdi dir="ltr">{dispute.active}</bdi>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">{t('m.disputes.atRisk')}</dt>
                  <dd className="mt-1">
                    <Money value={dispute.atRisk} asset={dispute.asset} strong />
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">{t('m.disputes.dueSoon')}</dt>
                  <dd className="mt-1 text-lg font-semibold">
                    <bdi dir="ltr">{dispute.dueSoon}</bdi>
                  </dd>
                </div>
              </dl>
            )}
          </Panel>
        )}
      </div>

      {can('payments:read') && overview.data && overview.data.recentPayments.length > 0 && (
        <Panel
          title={t('m.home.recent')}
          actions={
            <Link href="/m/payments" className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline">
              {t('action.viewAll')}
              <ArrowUpRight className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
            </Link>
          }
        >
          <DataTable caption={t('m.home.recent')} columns={columns} rows={overview.data.recentPayments} rowKey={(p) => p.id} href={(p) => `/m/payments/${p.id}`} />
        </Panel>
      )}
    </PortalPage>
  );
}
