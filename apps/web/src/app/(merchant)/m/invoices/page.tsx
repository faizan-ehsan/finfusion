'use client';

import { useState } from 'react';
import { FileText, LayoutTemplate, Plus } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Invoice } from '@/lib/merchant-api';
import { EmptyState } from '@/components/pay/shared';
import { DataTable, DateText, FilterBar, Kpi, KpiGrid, LinkButton, LoadMore, Money, Mono, PortalPage, SearchInput, StatusBadge, Tabs, usePaged, type Column } from '@/components/merchant/ui';

/**
 * Screen #15 — invoices: what is owed, what is late, what came in, and every
 * invoice with its state. A draft has no number yet (the number is given when
 * it is sent, so the sequence has no gaps); a late one says so beside its state.
 */

const VIEWS = ['all', 'draft', 'outstanding', 'overdue', 'paid', 'void'] as const;
type View = (typeof VIEWS)[number];

export default function InvoicesPage() {
  const t = useT();
  const { id, mode, can } = useM();
  const [view, setView] = useState<View>('all');
  const [search, setSearch] = useState('');
  const summary = useMQ(['invoices-summary'], (m, md) => merchantApi.invoiceSummary(m, md));
  const list = usePaged<Invoice>(
    (cursor) => merchantApi.invoices(id!, mode, { limit: 25, cursor, status: view === 'all' ? undefined : view, search: search || undefined }),
    [id, mode, view, search],
  );

  const columns: Array<Column<Invoice>> = [
    { key: 'number', header: t('m.invoices.number'), cell: (i) => (i.number ? <Mono>{i.number}</Mono> : <span className="text-muted">{t('m.invoices.draftNo')}</span>) },
    {
      key: 'customer',
      header: t('m.common.customer'),
      cell: (i) => <bdi className="line-clamp-1">{i.customer?.name ?? i.customer?.email ?? t('m.customers.unnamed')}</bdi>,
    },
    { key: 'total', header: t('m.common.total'), cell: (i) => <Money value={i.total} asset={i.asset} strong /> },
    { key: 'due', header: t('m.invoices.amountDue'), cell: (i) => (i.status === 'void' || i.status === 'draft' ? <span className="text-muted">—</span> : <Money value={i.amountDue} asset={i.asset} />), hideBelow: 'md' },
    {
      key: 'status',
      header: t('m.common.status'),
      cell: (i) => (
        <span className="inline-flex flex-wrap gap-1">
          <StatusBadge status={i.status} />
          {i.overdue && <StatusBadge status="overdue" />}
        </span>
      ),
    },
    { key: 'dueAt', header: t('m.invoices.dueOn'), cell: (i) => <DateText iso={i.dueAt} />, align: 'end', hideBelow: 'sm' },
  ];

  return (
    <PortalPage
      title={t('m.invoices.title')}
      description={t('m.invoices.subtitle')}
      perm="invoices:read"
      actions={
        <>
          <LinkButton href="/m/invoices/templates" variant="outline">
            <LayoutTemplate className="h-4 w-4" aria-hidden />
            {t('m.nav.templates')}
          </LinkButton>
          {can('invoices:write') && (
            <LinkButton href="/m/invoices/new">
              <Plus className="h-4 w-4" aria-hidden />
              {t('m.home.newInvoice')}
            </LinkButton>
          )}
        </>
      }
    >
      {(summary.data?.data ?? []).map((s) => (
        <section key={s.asset} aria-label={t('m.invoices.summaryIn', { asset: s.asset })}>
          <KpiGrid>
            <Kpi label={t('m.invoices.outstanding')} value={<Money value={s.outstanding.amount} asset={s.asset} strong />} hint={t('m.invoices.countHint', { count: s.outstanding.count })} />
            <Kpi label={t('m.invoices.overdue')} tone={s.overdue.count > 0 ? 'danger' : 'default'} value={<Money value={s.overdue.amount} asset={s.asset} strong />} hint={t('m.invoices.countHint', { count: s.overdue.count })} />
            <Kpi label={t('m.invoices.paid30')} tone="success" value={<Money value={s.paidLast30Days} asset={s.asset} strong />} />
            <Kpi label={t('m.invoices.drafts')} value={<span className="tabular-nums">{s.drafts}</span>} />
          </KpiGrid>
        </section>
      ))}
      <Tabs label={t('m.invoices.filter')} value={view} onChange={setView} tabs={VIEWS.map((v) => ({ id: v, label: t(`m.invoices.view.${v}` as MessageKey) }))} />
      <FilterBar>
        <SearchInput label={t('m.common.search')} placeholder={t('m.invoices.searchHint')} value={search} onChange={setSearch} />
      </FilterBar>
      <DataTable
        caption={t('m.invoices.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(i) => i.id}
        href={(i) => `/m/invoices/${i.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={
          <EmptyState
            icon={FileText}
            title={view === 'all' && !search ? t('m.invoices.none') : t('m.payments.noMatch')}
            body={t('m.invoices.noneBody')}
            action={can('invoices:write') && view === 'all' && !search ? <LinkButton href="/m/invoices/new">{t('m.home.newInvoice')}</LinkButton> : undefined}
          />
        }
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
    </PortalPage>
  );
}
