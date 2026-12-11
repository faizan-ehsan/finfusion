'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { HeartPulse, Plus, RotateCcw, X } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Subscription } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/pay/shared';
import { ApiErrorNotice, DataTable, DateText, Kpi, KpiGrid, Money, Notice, Panel, PortalPage, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #22 — failed payments (dunning): the retry schedule, what it won back
 * and what it lost in the last thirty days, and every subscription behind on a
 * payment with its next retry — which can also be run now.
 *
 * The schedule is days after the first failure (each later than the one
 * before, 1–30, at most six); after the last retry fails, the subscription is
 * canceled. In test mode a day is a minute, so a whole schedule plays out while
 * you watch.
 */
export default function DunningPage() {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id, mode, can } = useM();
  const q = useMQ(['dunning'], (m, md) => merchantApi.dunning(m, md, { limit: 100 }));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const write = can('subscriptions:write');

  async function retry(s: Subscription) {
    setBusy(s.id);
    setError(null);
    setNotice(null);
    try {
      await merchantApi.retrySubscription(id!, mode, s.id);
      await client.invalidateQueries({ queryKey: ['m', id] });
      setNotice(t('m.sub.retried'));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const columns: Array<Column<Subscription>> = [
    { key: 'customer', header: t('m.common.customer'), cell: (s) => <bdi className="line-clamp-1">{s.customer?.name ?? s.customer?.email ?? t('m.customers.unnamed')}</bdi> },
    { key: 'plan', header: t('m.subs.plan'), cell: (s) => <bdi>{s.plan.name}</bdi>, hideBelow: 'md' },
    { key: 'due', header: t('m.sub.due'), cell: (s) => (s.dunning ? <Money value={s.dunning.amountDue} asset={s.asset} strong /> : '—') },
    { key: 'tries', header: t('m.sub.attempts'), cell: (s) => <span className="tabular-nums">{s.dunning?.attempts ?? 0}</span>, hideBelow: 'sm' },
    { key: 'why', header: t('m.sub.reason'), cell: (s) => (s.dunning?.lastFailure?.message ? <bdi className="line-clamp-1 text-xs">{s.dunning.lastFailure.message}</bdi> : '—'), hideBelow: 'lg' },
    { key: 'next', header: t('m.dunning.nextRetry'), cell: (s) => (s.dunning?.nextRetryAt ? <DateText iso={s.dunning.nextRetryAt} time /> : <span className="text-muted">{t('m.subs.noMoreRetries')}</span>) },
    {
      key: 'act',
      header: '',
      align: 'end',
      cell: (s) =>
        write ? (
          <Button size="sm" variant="outline" onClick={() => void retry(s)} loading={busy === s.id} disabled={busy !== null} aria-label={t('m.dunning.retryAria', { name: s.customer?.name ?? s.customer?.email ?? '' })}>
            <RotateCcw className="h-4 w-4" aria-hidden />
            {t('m.sub.retryNow')}
          </Button>
        ) : null,
    },
  ];

  return (
    <PortalPage title={t('m.dunning.title')} description={t('m.dunning.subtitle')} perm="subscriptions:read" back={{ href: '/m/subscriptions', label: t('m.subs.title') }}>
      {notice && <Notice tone="success">{notice}</Notice>}
      {error && <Notice tone="danger">{error}</Notice>}
      {q.error ? <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} /> : null}
      {(q.data?.last30Days ?? []).map((r) => (
        <section key={r.asset} aria-label={t('m.dunning.resultsIn', { asset: r.asset })}>
          <KpiGrid>
            <Kpi label={t('m.dunning.recovered')} tone="success" value={<Money value={r.recovered.amount} asset={r.asset} strong />} hint={t('m.invoices.countHint', { count: r.recovered.count })} />
            <Kpi label={t('m.dunning.lost')} tone={r.lost.count > 0 ? 'danger' : 'default'} value={<Money value={r.lost.amount} asset={r.asset} strong />} hint={t('m.invoices.countHint', { count: r.lost.count })} />
          </KpiGrid>
        </section>
      ))}
      {q.data && <Schedule days={q.data.schedule.retryDays} daySeconds={q.data.schedule.dayLengthSeconds} canEdit={write} />}
      <Panel title={t('m.dunning.behind')} description={t('m.dunning.behindBody')}>
        <DataTable
          caption={t('m.dunning.behind')}
          columns={columns}
          rows={q.data?.data}
          rowKey={(s) => s.id}
          href={(s) => `/m/subscriptions/${s.id}`}
          loading={q.isLoading}
          empty={<EmptyState icon={HeartPulse} title={t('m.dunning.none')} body={t('m.dunning.noneBody')} />}
        />
      </Panel>
    </PortalPage>
  );
}

function Schedule({ days, daySeconds, canEdit }: { days: number[]; daySeconds: number; canEdit: boolean }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const [draft, setDraft] = useState<string[]>(days.map(String));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setDraft(days.map(String)), [days]);

  const nums = draft.map((d) => (/^\d{1,2}$/.test(d) ? Number(d) : NaN));
  const problem =
    draft.length < 1 || draft.length > 6
      ? t('m.dunning.countBad')
      : nums.some((n) => Number.isNaN(n) || n < 1 || n > 30)
        ? t('m.dunning.rangeBad')
        : nums.some((n, i) => i > 0 && n <= nums[i - 1])
          ? t('m.dunning.orderBad')
          : null;
  const changed = draft.join(',') !== days.join(',');

  async function save() {
    if (problem) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await merchantApi.putDunningSettings(id!, { retryDays: nums });
      await client.invalidateQueries({ queryKey: ['m', id] });
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.dunning.schedule')} description={t('m.dunning.scheduleBody')}>
      <ol className="flex flex-wrap items-end gap-3" aria-label={t('m.dunning.schedule')}>
        {draft.map((d, i) => (
          <li key={i} className="flex items-end gap-1">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted">{t('m.dunning.retryN', { n: i + 1 })}</span>
              <span className="flex h-10 items-center gap-1 rounded-lg border border-border bg-surface px-2 focus-within:border-primary">
                <input
                  inputMode="numeric"
                  dir="ltr"
                  value={d}
                  disabled={!canEdit}
                  onChange={(e) => setDraft(draft.map((x, j) => (j === i ? e.target.value.replace(/\D/g, '').slice(0, 2) : x)))}
                  className="w-10 bg-transparent text-center text-sm tabular-nums outline-none"
                  aria-label={t('m.dunning.retryAfter', { n: i + 1 })}
                />
                <span className="text-xs text-muted">{t('m.dunning.days')}</span>
              </span>
            </label>
            {canEdit && draft.length > 1 && (
              <button type="button" onClick={() => setDraft(draft.filter((_, j) => j !== i))} className="mb-2 rounded p-1 text-muted hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary" aria-label={t('m.dunning.removeRetry', { n: i + 1 })}>
                <X className="h-4 w-4" aria-hidden />
              </button>
            )}
          </li>
        ))}
        {canEdit && draft.length < 6 && (
          <li>
            <Button type="button" size="sm" variant="outline" onClick={() => setDraft([...draft, String(Math.min(30, (nums[nums.length - 1] || 0) + 3))])}>
              <Plus className="h-4 w-4" aria-hidden />
              {t('m.dunning.addRetry')}
            </Button>
          </li>
        )}
      </ol>
      <p className="mt-3 text-sm text-muted">{t('m.dunning.final')}</p>
      {daySeconds < 86_400 && <p className="mt-1 text-xs text-muted">{t('m.dunning.sandboxDay', { seconds: daySeconds })}</p>}
      {problem && (
        <p className="mt-2 text-sm text-danger" role="alert">
          {problem}
        </p>
      )}
      {error && <Notice tone="danger" className="mt-3">{error}</Notice>}
      {saved && !changed && <Notice tone="success" className="mt-3">{t('m.dunning.saved')}</Notice>}
      {canEdit && (
        <div className="mt-4 flex gap-2">
          <Button size="sm" onClick={() => void save()} loading={busy} disabled={!changed || problem !== null}>
            {t('m.common.save')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDraft(days.map(String))} disabled={!changed || busy}>
            {t('m.dunning.reset')}
          </Button>
        </div>
      )}
    </Panel>
  );
}
