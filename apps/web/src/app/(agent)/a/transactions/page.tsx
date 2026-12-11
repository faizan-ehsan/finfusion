'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { agentsApi, saveDocument, type AgentTx } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import {
  DataTable,
  DateText,
  GPage,
  GStatus,
  LoadMore,
  Money,
  Mono,
  SelectField,
  usePaged,
  useErrorText,
  type Column,
} from '@/components/growth/ui';

const KINDS = [
  '',
  'cash_in',
  'cash_out',
  'float_topup',
  'float_distribute',
  'float_recall',
  'settlement',
] as const;
const STATUSES = [
  '',
  'posted',
  'awaiting_otp',
  'pending',
  'failed',
  'expired',
  'canceled',
] as const;

/** Agent #6 — every operation at this counter, filtered by kind and status, and exported as CSV. */
export default function AgentTransactionsPage() {
  const t = useT();
  const errorText = useErrorText();
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = usePaged<AgentTx>(
    (cursor) => agentsApi.transactions({ kind, status, cursor }),
    [kind, status],
    { live: { everyMs: 15_000, key: (r) => r.id } },
  );

  const columns: Array<Column<AgentTx>> = [
    {
      key: 'kind',
      header: t('g.tx.col.kind'),
      cell: (r) => <span className="font-medium">{t(`g.tx.kind.${r.kind}` as MessageKey)}</span>,
    },
    {
      key: 'customer',
      header: t('g.tx.col.customer'),
      hideBelow: 'md',
      cell: (r) => (r.customerLabel ? <bdi>{r.customerLabel}</bdi> : '—'),
    },
    {
      key: 'amount',
      header: t('g.tx.col.amount'),
      align: 'end',
      cell: (r) => (
        <Money
          value={`${r.direction === 'in' ? '+' : '−'}${r.amount}`}
          asset="PKR"
          className={r.direction === 'in' ? 'text-success' : ''}
        />
      ),
    },
    {
      key: 'commission',
      header: t('g.tx.col.commission'),
      align: 'end',
      hideBelow: 'sm',
      cell: (r) => (Number(r.commission) > 0 ? <Money value={r.commission} asset="PKR" /> : '—'),
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (r) => <GStatus status={r.status} /> },
    {
      key: 'when',
      header: t('g.tx.col.when'),
      hideBelow: 'sm',
      cell: (r) => <DateText iso={r.createdAt} time />,
    },
    {
      key: 'ref',
      header: t('g.tx.col.ref'),
      hideBelow: 'lg',
      cell: (r) => <Mono>{r.id.slice(0, 8)}</Mono>,
    },
  ];

  return (
    <GPage
      title={t('g.tx.title')}
      description={t('g.tx.intro')}
      actions={
        <Button
          variant="outline"
          loading={exporting}
          onClick={() => {
            setExporting(true);
            setError(null);
            agentsApi
              .exportCsv()
              .then((res) => saveDocument(res, 'agent-transactions.csv'))
              .catch((e: unknown) => setError(errorText(e)))
              .finally(() => setExporting(false));
          }}
        >
          <Download className="h-4 w-4" aria-hidden /> {t('g.exportCsv')}
        </Button>
      }
    >
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:max-w-xl">
        <SelectField
          label={t('g.tx.col.kind')}
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          options={KINDS.map((k) => ({
            value: k,
            label: k ? t(`g.tx.kind.${k}` as MessageKey) : t('g.all'),
          }))}
        />
        <SelectField
          label={t('g.tx.col.status')}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          options={STATUSES.map((s) => ({
            value: s,
            label: s ? t(`g.status.${s}` as MessageKey) : t('g.all'),
          }))}
        />
      </div>
      <DataTable
        caption={t('g.tx.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(r) => r.id}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<p className="text-sm text-muted">{t('g.tx.none')}</p>}
      />
      <LoadMore
        hasMore={list.hasMore}
        loading={list.loading}
        onMore={() => void list.more()}
        shown={list.rows?.length ?? 0}
      />
    </GPage>
  );
}
