'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Download, Landmark, Play } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, saveDocument, type Settlement } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import {
  ApiErrorNotice,
  DataTable,
  DateText,
  FilterBar,
  LinkButton,
  LoadMore,
  Modal,
  Money,
  Mono,
  Notice,
  Panel,
  PortalPage,
  SelectFilter,
  StatusBadge,
  Switch,
  usePaged,
  useErrorText,
  type Column,
} from '@/components/merchant/ui';

/**
 * Screen #23 — settlement runs: how paid money reaches the balance. A payment
 * settles two days after it is paid (T+2), less its fee and the 10% held in
 * reserve; the reserve comes back ninety days later; anything the business owes
 * (a lost dispute, its 15.00 fee) is recovered from the run first. Each run
 * opens (`?s=<id>`) to the payments, releases and recoveries inside it, and
 * downloads as CSV for the books.
 *
 * In test mode the sandbox day is a minute, and "Run now" settles at once.
 */
export default function SettlementsPage() {
  return (
    <Suspense fallback={<RowSkeleton rows={5} />}>
      <Settlements />
    </Suspense>
  );
}

function Settlements() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const { id, mode, can } = useM();
  const [status, setStatus] = useState('');
  const [running, setRunning] = useState(false);
  const balance = useMQ(['balance'], (m, md) => merchantApi.balance(m, md));
  const list = usePaged<Settlement>((cursor) => merchantApi.settlements(id!, mode, { limit: 25, cursor, status: status || undefined }), [id, mode, status]);
  const open = params.get('s');

  const columns: Array<Column<Settlement>> = [
    { key: 'date', header: t('m.settle.runDate'), cell: (s) => <DateText iso={s.runDate} /> },
    { key: 'net', header: t('m.settle.toBalance'), cell: (s) => <Money value={s.net} asset={s.asset} strong /> },
    { key: 'gross', header: t('m.settle.gross'), cell: (s) => <Money value={s.gross} asset={s.asset} />, hideBelow: 'md' },
    { key: 'fees', header: t('m.common.fee'), cell: (s) => <Money value={s.fees} asset={s.asset} />, hideBelow: 'lg' },
    { key: 'n', header: t('m.settle.payments'), cell: (s) => <span className="tabular-nums">{s.paymentCount}</span>, hideBelow: 'sm' },
    { key: 'status', header: t('m.common.status'), cell: (s) => <StatusBadge status={s.status} /> },
    { key: 'trigger', header: t('m.settle.trigger'), cell: (s) => t(`m.settle.trigger.${s.trigger}` as MessageKey), align: 'end', hideBelow: 'lg' },
  ];

  return (
    <PortalPage
      title={t('m.settle.title')}
      description={t('m.settle.subtitle')}
      perm="finance:read"
      actions={
        <>
          <LinkButton href="/m/balance" variant="outline">
            <Landmark className="h-4 w-4" aria-hidden />
            {t('m.nav.balance')}
          </LinkButton>
          {mode === 'test' && can('developers:manage') && (
            <Button size="sm" onClick={() => setRunning(true)}>
              <Play className="h-4 w-4" aria-hidden />
              {t('m.settle.runNow')}
            </Button>
          )}
        </>
      }
    >
      <Panel>
        <div className="flex flex-wrap items-start gap-4">
          <CalendarClock className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
          <div className="min-w-0 flex-1 space-y-1 text-sm">
            <p className="font-medium">{t('m.settle.howTitle')}</p>
            <p className="text-muted">{t('m.settle.how')}</p>
            {balance.data && (
              <p className="text-muted">
                {balance.data.nextRunAt ? (
                  <>
                    {t('m.balance.nextRun')}: <DateText iso={balance.data.nextRunAt} time />
                  </>
                ) : null}
                {balance.data.daySeconds < 86_400 && <> · {t('m.settle.sandboxDay', { seconds: balance.data.daySeconds })}</>}
              </p>
            )}
          </div>
        </div>
      </Panel>
      <FilterBar>
        <SelectFilter
          label={t('m.common.status')}
          value={status}
          onChange={setStatus}
          options={[{ value: '', label: t('m.common.all') }, ...['completed', 'posting', 'pending', 'failed'].map((s) => ({ value: s, label: t(`m.status.${s}` as MessageKey) }))]}
        />
      </FilterBar>
      <DataTable
        caption={t('m.settle.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(s) => s.id}
        href={(s) => `/m/settlements?s=${s.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Landmark} title={t('m.settle.none')} body={mode === 'test' ? t('m.settle.noneBodyTest') : t('m.settle.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      <SettlementDialog settlementId={open} onClose={() => router.push('/m/settlements')} />
      {running && (
        <TestRun
          onClose={() => setRunning(false)}
          onDone={() => {
            setRunning(false);
            void list.reload();
          }}
        />
      )}
    </PortalPage>
  );
}

function SettlementDialog({ settlementId, onClose }: { settlementId: string | null; onClose: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const q = useMQ(['settlement', settlementId], (m, md) => merchantApi.settlement(m, md, settlementId!), { enabled: Boolean(settlementId) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = q.data;

  async function csv() {
    if (!s) return;
    setBusy(true);
    setError(null);
    try {
      await saveDocument(await merchantApi.settlementCsv(id!, mode, s.id), `settlement-${s.runDate.slice(0, 10)}-${s.asset}.csv`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const lines: Array<[MessageKey, string, 'plus' | 'minus' | 'total']> = s
    ? [
        ['m.settle.gross', s.gross, 'plus'],
        ['m.common.fee', s.fees, 'minus'],
        ['m.settle.reserveHeld', s.reserveHeld, 'minus'],
        ['m.settle.adjustments', s.adjustments, 'minus'],
        ['m.settle.settled', s.settled, 'total'],
        ['m.settle.recoveredLine', s.recovered.total, 'minus'],
        ['m.settle.reserveReleased', s.reserveReleased, 'plus'],
        ['m.settle.toBalance', s.net, 'total'],
      ]
    : [];

  return (
    <Modal open={Boolean(settlementId)} wide title={s ? t('m.settle.runOf', { date: s.runDate.slice(0, 10), asset: s.asset }) : t('m.settle.title')} onClose={onClose} busy={busy}>
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !s ? (
        <RowSkeleton rows={4} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusBadge status={s.status} />
            <Button size="sm" variant="outline" onClick={() => void csv()} loading={busy}>
              <Download className="h-4 w-4" aria-hidden />
              {t('m.common.downloadCsv')}
            </Button>
          </div>
          <dl className="space-y-1.5 rounded-xl border border-border p-4 text-sm">
            {lines.map(([label, value, kind]) => (
              <div key={label} className={kind === 'total' ? 'flex justify-between gap-2 border-t border-border pt-1.5 font-semibold' : 'flex justify-between gap-2'}>
                <dt className={kind === 'total' ? '' : 'text-muted'}>
                  {kind === 'minus' ? '− ' : kind === 'plus' ? '+ ' : ''}
                  {t(label)}
                </dt>
                <dd>
                  <Money value={value} asset={s.asset} strong={kind === 'total'} />
                </dd>
              </div>
            ))}
          </dl>
          {/[1-9]/.test(s.recovered.total) && (
            <Notice tone="info" title={t('m.settle.recoveredTitle')}>
              {t('m.settle.recoveredBody', { losses: s.recovered.disputeLosses, fees: s.recovered.disputeFees, asset: s.asset })}
            </Notice>
          )}
          <h3 className="pt-2 font-display text-sm font-semibold">{t('m.settle.paymentsIn', { count: s.payments.total })}</h3>
          {s.payments.data.length === 0 ? (
            <p className="text-sm text-muted">{t('m.settle.noPayments')}</p>
          ) : (
            <DataTable
              caption={t('m.settle.paymentsIn', { count: s.payments.total })}
              rows={s.payments.data}
              rowKey={(p) => p.paymentId}
              href={(p) => `/m/payments/${p.paymentId}`}
              columns={[
                { key: 'r', header: t('m.common.reference'), cell: (p) => (p.orderReference ? <Mono>{p.orderReference}</Mono> : <bdi className="line-clamp-1">{p.description ?? '—'}</bdi>) },
                { key: 'g', header: t('m.settle.gross'), cell: (p) => <Money value={p.gross} asset={s.asset} /> },
                { key: 'f', header: t('m.common.fee'), cell: (p) => <Money value={p.fee} asset={s.asset} />, hideBelow: 'sm' },
                { key: 'h', header: t('m.common.reserve'), cell: (p) => <Money value={p.reserveHeld} asset={s.asset} />, hideBelow: 'md' },
                { key: 's', header: t('m.settle.settled'), cell: (p) => <Money value={p.settled} asset={s.asset} strong />, align: 'end' },
              ]}
            />
          )}
          {s.payments.truncated && <p className="text-xs text-muted">{t('m.settle.truncated')}</p>}
          {s.releases.total > 0 && (
            <p className="text-sm text-muted">
              {t('m.settle.releases', { count: s.releases.total })} <Money value={s.reserveReleased} asset={s.asset} />
            </p>
          )}
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}

function TestRun({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const [includeReserve, setIncludeReserve] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Settlement[] | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const r = await merchantApi.testRun(id!, { includeReserve });
      await client.invalidateQueries({ queryKey: ['m', id] });
      setResult(r.data);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('m.settle.runTitle')}
      description={t('m.settle.runBody')}
      onClose={result ? onDone : onClose}
      busy={busy}
      footer={
        result ? (
          <Button onClick={onDone}>{t('m.common.done')}</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void run()} loading={busy}>
              {t('m.settle.runNow')}
            </Button>
          </>
        )
      }
    >
      {result ? (
        result.length === 0 ? (
          <Notice>{t('m.settle.runNothing')}</Notice>
        ) : (
          <Notice tone="success" title={t('m.settle.runDone', { count: result.length })}>
            {result.map((s) => (
              <span key={s.id} className="me-3 inline-block">
                <Money value={s.net} asset={s.asset} strong />
              </span>
            ))}
          </Notice>
        )
      ) : (
        <Switch checked={includeReserve} onChange={setIncludeReserve} label={t('m.settle.includeReserve')} description={t('m.settle.includeReserveHint')} />
      )}
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
