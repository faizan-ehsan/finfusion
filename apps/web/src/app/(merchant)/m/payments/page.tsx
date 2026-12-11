'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CreditCard, FilterX } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Payment } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { DataTable, DateFilter, DateText, FilterBar, LoadMore, Money, Mono, PortalPage, SearchInput, SelectFilter, StatusBadge, usePaged, type Column } from '@/components/merchant/ui';

/**
 * Screen #5 — every payment, newest first: filter by status, method, channel
 * and day, search by order reference, description, payment id or a card's last
 * four. Each row opens the payment (#6), where it is refunded.
 */
export default function PaymentsPage() {
  // `?customer=` comes from a customer's history; reading the URL needs a boundary.
  return (
    <Suspense fallback={<RowSkeleton rows={5} />}>
      <Payments />
    </Suspense>
  );
}

function Payments() {
  const t = useT();
  const router = useRouter();
  const customerId = useSearchParams().get('customer') ?? '';
  const { id, mode } = useM();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [method, setMethod] = useState('');
  const [source, setSource] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const badRange = from !== '' && to !== '' && to < from;
  const list = usePaged<Payment>(
    (cursor) => merchantApi.payments(id!, mode, { limit: 25, cursor, search, status, method, source, customerId, from: badRange ? '' : from, to: badRange ? '' : to }),
    [id, mode, search, status, method, source, customerId, from, to],
  );
  const filtered = Boolean(search || status || method || source || from || to || customerId);

  const columns: Array<Column<Payment>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (p) => <Money value={p.amount} asset={p.asset} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (p) => <StatusBadge status={p.status} /> },
    {
      key: 'refunded',
      header: t('m.payments.refunded'),
      cell: (p) => (p.refundStatus === 'none' ? <span className="text-muted">—</span> : <StatusBadge status={p.refundStatus} />),
      hideBelow: 'lg',
    },
    { key: 'method', header: t('m.common.method'), cell: (p) => (p.card ? <span>{t('m.method.card')} <Mono>•••• {p.card.last4}</Mono></span> : t(`m.method.${p.method}` as MessageKey)), hideBelow: 'sm' },
    { key: 'source', header: t('m.common.source'), cell: (p) => t(`m.source.${p.source}` as MessageKey), hideBelow: 'md' },
    { key: 'what', header: t('m.common.description'), cell: (p) => <bdi className="line-clamp-1">{p.orderReference ?? p.description ?? '—'}</bdi>, hideBelow: 'lg' },
    { key: 'date', header: t('m.common.date'), cell: (p) => <DateText iso={p.createdAt} time />, align: 'end' },
  ];

  return (
    <PortalPage title={t('m.payments.title')} description={t('m.payments.subtitle')} perm="payments:read">
      <FilterBar>
        <SearchInput label={t('m.common.search')} placeholder={t('m.payments.searchHint')} value={search} onChange={setSearch} />
        <SelectFilter
          label={t('m.common.status')}
          value={status}
          onChange={setStatus}
          options={[{ value: '', label: t('m.common.all') }, ...['succeeded', 'failed', 'requires_action', 'processing', 'canceled'].map((s) => ({ value: s, label: t(`m.status.${s}` as MessageKey) }))]}
        />
        <SelectFilter label={t('m.common.method')} value={method} onChange={setMethod} options={[{ value: '', label: t('m.common.all') }, { value: 'wallet', label: t('m.method.wallet') }, { value: 'card', label: t('m.method.card') }]} />
        <SelectFilter
          label={t('m.common.source')}
          value={source}
          onChange={setSource}
          options={[{ value: '', label: t('m.common.all') }, ...['checkout', 'api', 'link', 'button', 'pos', 'invoice', 'subscription'].map((s) => ({ value: s, label: t(`m.source.${s}` as MessageKey) }))]}
        />
        <DateFilter label={t('m.common.from')} value={from} onChange={setFrom} />
        <DateFilter label={t('m.common.to')} value={to} onChange={setTo} />
        {filtered && (
          <Button
            variant="ghost"
            size="sm"
            className="mb-0.5"
            onClick={() => {
              setSearch('');
              setStatus('');
              setMethod('');
              setSource('');
              setFrom('');
              setTo('');
              if (customerId) router.push('/m/payments');
            }}
          >
            <FilterX className="h-4 w-4" aria-hidden />
            {t('m.payments.clear')}
          </Button>
        )}
      </FilterBar>
      {customerId && <p className="text-sm text-muted">{t('m.payments.forCustomer')}</p>}
      {badRange && <p className="text-sm text-danger" role="alert">{t('m.payments.badRange')}</p>}
      <DataTable
        caption={t('m.payments.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(p) => p.id}
        href={(p) => `/m/payments/${p.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={CreditCard} title={filtered ? t('m.payments.noMatch') : t('m.payments.none')} body={filtered ? t('m.payments.noMatchBody') : mode === 'test' ? t('m.home.emptyBodyTest') : t('m.home.emptyBodyLive')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
    </PortalPage>
  );
}
