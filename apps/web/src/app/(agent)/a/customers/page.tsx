'use client';

import { useQuery } from '@tanstack/react-query';
import { useT } from '@/lib/i18n';
import { agentsApi } from '@/lib/growth-api';
import { DataTable, DateText, GPage, Money, type Column } from '@/components/growth/ui';

type Row = Awaited<ReturnType<typeof agentsApi.customers>>['data'][number];

/** Agent #8 — the people this counter has served, names masked as the customer sees them at the counter. */
export default function AgentCustomersPage() {
  const t = useT();
  const q = useQuery({ queryKey: ['agent-customers'], queryFn: () => agentsApi.customers() });
  const columns: Array<Column<Row>> = [
    {
      key: 'name',
      header: t('g.cash.customer'),
      cell: (r) => <bdi className="font-medium">{r.customerLabel}</bdi>,
    },
    {
      key: 'in',
      header: t('g.cust.cashIns'),
      align: 'end',
      cell: (r) => (
        <span>
          {r.cashIns} · <Money value={r.cashedIn} asset="PKR" />
        </span>
      ),
    },
    {
      key: 'out',
      header: t('g.cust.cashOuts'),
      align: 'end',
      cell: (r) => (
        <span>
          {r.cashOuts} · <Money value={r.cashedOut} asset="PKR" />
        </span>
      ),
    },
    {
      key: 'last',
      header: t('g.cust.last'),
      hideBelow: 'sm',
      cell: (r) => <DateText iso={r.lastServedAt} relative />,
    },
  ];
  return (
    <GPage title={t('g.cust.title')} description={t('g.cust.intro')}>
      <DataTable
        caption={t('g.cust.title')}
        columns={columns}
        rows={q.data?.data}
        rowKey={(r) => r.customerUserId}
        loading={q.isLoading}
        error={q.error}
        onRetry={() => void q.refetch()}
        empty={<p className="text-sm text-muted">{t('g.cust.none')}</p>}
      />
    </GPage>
  );
}
