'use client';

import { useState } from 'react';
import { FileSpreadsheet, FileText, Receipt } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, saveDocument, type Statement } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DataTable, DateFilter, DateText, FilterBar, Money, Notice, Panel, PortalPage, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #24 — the fee statement and the VAT-ready report for a period: sales
 * by method with the rate charged, refunds and the fees they returned, the
 * reserve held and released, what settled and what was withdrawn, and — for
 * the tax return — the tax the business invoiced at each rate, its other sales,
 * and FinFusion's fees as a cost. Downloads as CSV for a spreadsheet or PDF for
 * the accountant.
 *
 * Days are UTC calendar days, as the service counts them; the default is this
 * month so far.
 */

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export default function StatementsPage() {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const now = new Date();
  const [from, setFrom] = useState(() => utcDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))));
  const [to, setTo] = useState(() => utcDay(now));
  const [busy, setBusy] = useState<'csv' | 'pdf' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const badRange = from !== '' && to !== '' && to < from;
  const q = useMQ(['statement', from, to], (m, md) => merchantApi.statement(m, md, { from: from || undefined, to: to || undefined }), { enabled: !badRange });

  async function download(format: 'csv' | 'pdf') {
    setBusy(format);
    setError(null);
    try {
      await saveDocument(await merchantApi.statementExport(id!, mode, format, { from: from || undefined, to: to || undefined }), `fee-statement-${from}-to-${to}.${format}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const s = q.data;
  return (
    <PortalPage
      title={t('m.stmt.title')}
      description={t('m.stmt.subtitle')}
      perm="finance:read"
      actions={
        <>
          <Button size="sm" variant="outline" onClick={() => void download('csv')} loading={busy === 'csv'} disabled={badRange || busy !== null}>
            <FileSpreadsheet className="h-4 w-4" aria-hidden />
            {t('m.common.downloadCsv')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void download('pdf')} loading={busy === 'pdf'} disabled={badRange || busy !== null}>
            <FileText className="h-4 w-4" aria-hidden />
            {t('m.common.downloadPdf')}
          </Button>
        </>
      }
    >
      <FilterBar>
        <DateFilter label={t('m.common.from')} value={from} onChange={setFrom} />
        <DateFilter label={t('m.common.to')} value={to} onChange={setTo} />
      </FilterBar>
      {badRange && (
        <p className="text-sm text-danger" role="alert">
          {t('m.payments.badRange')}
        </p>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !s ? (
        badRange ? null : <RowSkeleton rows={6} />
      ) : (
        <>
          <Panel>
            <div className="flex flex-wrap justify-between gap-3 text-sm">
              <div>
                <p className="font-semibold">
                  <bdi>{s.business.legalName ?? s.business.name}</bdi>
                </p>
                {s.business.vatNumber && (
                  <p className="text-muted">
                    {t('m.stmt.vatNo')}{' '}
                    <bdi dir="ltr" className="font-mono">
                      {s.business.vatNumber}
                    </bdi>
                  </p>
                )}
              </div>
              <div className="text-end text-muted">
                <p>
                  <DateText iso={`${s.period.from}T00:00:00Z`} /> – <DateText iso={`${s.period.to}T00:00:00Z`} />
                </p>
                <p className="text-xs">
                  {t('m.stmt.generated')} <DateText iso={s.generatedAt} time />
                </p>
              </div>
            </div>
          </Panel>
          {s.currencies.length === 0 ? <EmptyState icon={Receipt} title={t('m.stmt.none')} body={t('m.stmt.noneBody')} /> : s.currencies.map((c) => <CurrencyStatement key={c.asset} c={c} />)}
          <p className="text-xs text-muted">{t('m.stmt.footnote')}</p>
        </>
      )}
    </PortalPage>
  );
}

function Rows({ rows, asset }: { rows: Array<[MessageKey, string, boolean?]>; asset: string }) {
  const t = useT();
  return (
    <dl className="space-y-1.5 text-sm">
      {rows.map(([label, value, strong]) => (
        <div key={label} className={strong ? 'flex justify-between gap-2 border-t border-border pt-1.5 font-semibold' : 'flex justify-between gap-2'}>
          <dt className={strong ? '' : 'text-muted'}>{t(label)}</dt>
          <dd>
            <Money value={value} asset={asset} strong={strong} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function CurrencyStatement({ c }: { c: Statement['currencies'][number] }) {
  const t = useT();
  return (
    <section className="space-y-4" aria-label={t('m.stmt.in', { asset: c.asset })}>
      <h2 className="font-display text-lg font-semibold">{t('m.stmt.in', { asset: c.asset })}</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title={t('m.stmt.sales')} description={t('m.stmt.salesCount', { count: c.sales.payments })}>
          <DataTable
            caption={t('m.stmt.sales')}
            rows={c.sales.byMethod}
            rowKey={(r) => r.method}
            columns={[
              { key: 'm', header: t('m.common.method'), cell: (r) => t(`m.method.${r.method}` as MessageKey) },
              { key: 'r', header: t('m.stmt.rate'), cell: (r) => <bdi dir="ltr">{r.rate}</bdi>, hideBelow: 'sm' },
              { key: 'n', header: t('m.stmt.count'), cell: (r) => <span className="tabular-nums">{r.payments}</span>, align: 'end' },
              { key: 'g', header: t('m.settle.gross'), cell: (r) => <Money value={r.gross} asset={c.asset} />, align: 'end' },
              { key: 'f', header: t('m.common.fee'), cell: (r) => <Money value={r.fees} asset={c.asset} />, align: 'end' },
            ]}
          />
          <div className="mt-3">
            <Rows asset={c.asset} rows={[['m.stmt.grossSales', c.sales.gross, true]]} />
          </div>
        </Panel>
        <Panel title={t('m.stmt.fees')}>
          <Rows
            asset={c.asset}
            rows={[
              ['m.stmt.feesCharged', c.fees.charged],
              ['m.stmt.feesReturned', c.fees.returned],
              ['m.stmt.feesNet', c.fees.net, true],
            ]}
          />
          <p className="mt-3 text-xs text-muted">{t('m.stmt.refunds', { count: c.refunds.count, amount: c.refunds.amount, asset: c.asset })}</p>
        </Panel>
        <Panel title={t('m.stmt.moneyMoved')}>
          <Rows
            asset={c.asset}
            rows={[
              ['m.stmt.reserveHeld', c.reserve.held],
              ['m.stmt.reserveReleased', c.reserve.released],
              ['m.stmt.settled', c.settlements.settled],
              ['m.stmt.recovered', c.settlements.recovered],
              ['m.stmt.settledNet', c.settlements.net, true],
              ['m.stmt.withdrawn', c.withdrawals.amount],
            ]}
          />
          <p className="mt-3 text-xs text-muted">{t('m.stmt.runs', { runs: c.settlements.runs, withdrawals: c.withdrawals.count })}</p>
        </Panel>
        <Panel title={t('m.stmt.vat')} description={t('m.stmt.vatBody')}>
          {c.vat.invoiced.byRate.length > 0 ? (
            <DataTable
              caption={t('m.stmt.vat')}
              rows={c.vat.invoiced.byRate}
              rowKey={(r) => r.rate}
              columns={[
                { key: 'r', header: t('m.stmt.rate'), cell: (r) => <bdi dir="ltr">{r.rate}</bdi> },
                { key: 'b', header: t('m.stmt.taxable'), cell: (r) => <Money value={r.taxable} asset={c.asset} />, align: 'end' },
                { key: 't', header: t('m.inv.tax'), cell: (r) => <Money value={r.tax} asset={c.asset} />, align: 'end' },
              ]}
            />
          ) : (
            <p className="text-sm text-muted">{t('m.stmt.noInvoicedTax')}</p>
          )}
          <div className="mt-3">
            <Rows
              asset={c.asset}
              rows={[
                ['m.stmt.taxableTotal', c.vat.invoiced.taxable],
                ['m.stmt.taxTotal', c.vat.invoiced.tax, true],
                ['m.stmt.otherSales', c.vat.otherSales.gross],
                ['m.stmt.platformFees', c.vat.platformFees.net],
              ]}
            />
          </div>
          <p className="mt-3 text-xs text-muted">{t('m.stmt.invoiceCount', { count: c.vat.invoiced.invoices, other: c.vat.otherSales.payments })}</p>
        </Panel>
      </div>
    </section>
  );
}
