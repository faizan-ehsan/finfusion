'use client';

import { useEffect, useMemo, useState } from 'react';
import { Download, Printer, Store } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { dayWindow, localYmd, salesCsv, totalsByCurrency } from '@/lib/pos';
import { merchantApi, type Payment } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import {
  ApiErrorNotice,
  DataTable,
  DateFilter,
  DateText,
  FilterBar,
  LoadMore,
  Money,
  Mono,
  Notice,
  Panel,
  PortalPage,
  SelectFilter,
  StatusBadge,
  Tabs,
  useFmt,
  usePaged,
  type Column,
} from '@/components/merchant/ui';

/**
 * Screen #14 — in-store sales: every payment the till took, and the day close.
 *
 * **Day close** is the reconciliation: pick a day, and the screen totals what
 * the till took in it — sales, the fees, the reserve, what comes to the
 * business — per currency, beside each sale with the till's own receipt number,
 * so the cashier can tick them off against the drawer. The day is the
 * *merchant's* day (the browser's midnight to midnight), not UTC's: a shop in
 * Karachi that closes at 11 pm should not find its last hour filed under
 * tomorrow. The server filters by UTC day, so the screen asks for the UTC days
 * the local day overlaps and keeps only what falls inside it.
 *
 * The totals are exact sums of the API's decimal strings (`lib/decimal.ts`),
 * never floats.
 */

const PAGE = 100;
const MAX_PAGES = 30;

export default function PosHistoryPage() {
  const t = useT();
  const [tab, setTab] = useState<'day' | 'all'>('day');
  return (
    <PortalPage title={t('m.posHistory.title')} description={t('m.posHistory.subtitle')} perm="payments:read">
      <div className="print:hidden">
        <Tabs
          label={t('m.posHistory.title')}
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'day', label: t('m.posHistory.tab.day') },
            { id: 'all', label: t('m.posHistory.tab.all') },
          ]}
        />
      </div>
      {tab === 'day' ? <DayClose /> : <AllSales />}
    </PortalPage>
  );
}

function useSaleColumns(withDay: boolean): Array<Column<Payment>> {
  const t = useT();
  const f = useFmt();
  return [
    { key: 'amount', header: t('m.common.amount'), cell: (p) => <Money value={p.amount} asset={p.asset} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (p) => <StatusBadge status={p.status} /> },
    { key: 'ref', header: t('m.posHistory.till'), cell: (p) => (p.orderReference ? <Mono>{p.orderReference}</Mono> : <span className="text-muted">—</span>) },
    { key: 'method', header: t('m.common.method'), cell: (p) => (p.card ? <span>{t('m.method.card')} <Mono>•••• {p.card.last4}</Mono></span> : t(`m.method.${p.method}` as MessageKey)), hideBelow: 'sm' },
    { key: 'net', header: t('m.common.net'), cell: (p) => (p.status === 'succeeded' ? <Money value={p.net} asset={p.asset} /> : <span className="text-muted">—</span>), hideBelow: 'md' },
    {
      key: 'time',
      header: withDay ? t('m.common.date') : t('m.posHistory.time'),
      cell: (p) =>
        withDay ? (
          <DateText iso={p.createdAt} time />
        ) : (
          <time dateTime={p.createdAt} title={f.dateTime(p.createdAt)}>
            <bdi>{f.time(p.createdAt)}</bdi>
          </time>
        ),
      align: 'end',
    },
  ];
}

function DayClose() {
  const t = useT();
  const { id, mode } = useM();
  const [day, setDay] = useState(() => localYmd(new Date()));
  const [rows, setRows] = useState<Payment[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [truncated, setTruncated] = useState(false);
  const [nonce, setNonce] = useState(0);
  const columns = useSaleColumns(false);

  useEffect(() => {
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    let live = true;
    setRows(null);
    setError(null);
    setTruncated(false);
    void (async () => {
      try {
        const w = dayWindow(day);
        const all: Payment[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < MAX_PAGES; i++) {
          const page = await merchantApi.payments(id, mode, { limit: PAGE, cursor, source: 'pos', from: w.from, to: w.to });
          all.push(...page.data);
          cursor = page.meta.nextCursor;
          if (!page.meta.hasMore || !cursor) break;
          if (i === MAX_PAGES - 1) setTruncated(true);
        }
        if (live) setRows(all.filter((p) => Date.parse(p.createdAt) >= w.start && Date.parse(p.createdAt) < w.end));
      } catch (e) {
        if (live) setError(e);
      }
    })();
    return () => {
      live = false;
    };
  }, [id, mode, day, nonce]);

  const totals = useMemo(() => totalsByCurrency(rows ?? []), [rows]);
  const failed = (rows ?? []).filter((p) => p.status === 'failed').length;

  function downloadCsv() {
    if (!rows) return;
    const blob = new Blob([salesCsv(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `in-store-sales-${day}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 print:hidden">
        <FilterBar>
          <DateFilter label={t('m.posHistory.day')} value={day} onChange={setDay} />
          <Button variant="ghost" size="sm" className="mb-0.5" onClick={() => setNonce((n) => n + 1)}>
            {t('m.common.refresh')}
          </Button>
        </FilterBar>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={downloadCsv} disabled={!rows || rows.length === 0}>
            <Download className="h-4 w-4" aria-hidden />
            {t('m.common.downloadCsv')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => window.print()} disabled={!rows || rows.length === 0}>
            <Printer className="h-4 w-4" aria-hidden />
            {t('m.posHistory.print')}
          </Button>
        </div>
      </div>
      {error ? (
        <ApiErrorNotice error={error} onRetry={() => setNonce((n) => n + 1)} />
      ) : !rows ? (
        <RowSkeleton rows={4} />
      ) : rows.length === 0 ? (
        <EmptyState icon={Store} title={t('m.posHistory.noneDay')} body={t('m.posHistory.noneDayBody')} />
      ) : (
        <>
          <p className="hidden text-sm font-semibold print:block">{t('m.posHistory.printHeading', { day })}</p>
          {truncated && <Notice tone="warning">{t('m.posHistory.truncated', { count: PAGE * MAX_PAGES })}</Notice>}
          {totals.length === 0 ? (
            <Notice>{t('m.posHistory.noPaid')}</Notice>
          ) : (
            totals.map((c) => (
              <Panel key={c.asset} title={t('m.posHistory.totals', { asset: c.asset })}>
                <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
                  {(
                    [
                      ['m.posHistory.sales', <span key="n" className="tabular-nums">{c.sales}</span>],
                      ['m.posHistory.gross', <Money key="g" value={c.gross} asset={c.asset} strong />],
                      ['m.common.fee', <Money key="f" value={c.fees} asset={c.asset} />],
                      ['m.common.reserve', <Money key="r" value={c.reserve} asset={c.asset} />],
                      ['m.common.net', <Money key="t" value={c.net} asset={c.asset} strong />],
                      ['m.payments.refunded', <Money key="x" value={c.refunded} asset={c.asset} />],
                    ] as Array<[MessageKey, React.ReactNode]>
                  ).map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-xs font-medium uppercase tracking-wider text-muted">{t(label)}</dt>
                      <dd className="mt-1 text-lg">{value}</dd>
                    </div>
                  ))}
                </dl>
              </Panel>
            ))
          )}
          {failed > 0 && <p className="text-sm text-muted">{t('m.posHistory.failedCount', { count: failed })}</p>}
          <DataTable caption={t('m.posHistory.daySales', { day })} columns={columns} rows={rows} rowKey={(p) => p.id} href={(p) => `/m/payments/${p.id}`} />
          <p className="text-xs text-muted print:hidden">{t('m.posHistory.dayHint')}</p>
        </>
      )}
    </div>
  );
}

function AllSales() {
  const t = useT();
  const { id, mode } = useM();
  const [status, setStatus] = useState('');
  const columns = useSaleColumns(true);
  const list = usePaged<Payment>((cursor) => merchantApi.payments(id!, mode, { limit: 25, cursor, source: 'pos', status }), [id, mode, status]);
  return (
    <div className="space-y-4">
      <FilterBar>
        <SelectFilter
          label={t('m.common.status')}
          value={status}
          onChange={setStatus}
          options={[{ value: '', label: t('m.common.all') }, ...['succeeded', 'failed', 'processing'].map((s) => ({ value: s, label: t(`m.status.${s}` as MessageKey) }))]}
        />
      </FilterBar>
      <DataTable
        caption={t('m.posHistory.tab.all')}
        columns={columns}
        rows={list.rows}
        rowKey={(p) => p.id}
        href={(p) => `/m/payments/${p.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Store} title={t('m.posHistory.none')} body={t('m.posHistory.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
    </div>
  );
}
