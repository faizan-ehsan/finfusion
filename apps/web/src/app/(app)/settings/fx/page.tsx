'use client';

import { useCallback, useEffect, useState } from 'react';
import { BellRing, Repeat, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { fmt } from '@/lib/money';

interface Alert {
  id: string;
  fromAsset: string;
  toAsset: string;
  direction: 'above' | 'below';
  thresholdRate: string;
  active: boolean;
}
interface Rule extends Alert {
  amountMinor: string;
  enabled: boolean;
}

/** FX automation — alerts and auto-convert rules on one page (M02 settings). */
export default function FxSettingsPage() {
  const t = useT();
  const { ready } = useRequireAuth();
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ fromAsset: 'USD', toAsset: 'PKR', direction: 'above' as 'above' | 'below', thresholdRate: '280', amount: '100' });
  const [busy, setBusy] = useState<'alert' | 'rule' | null>(null);

  const load = useCallback(async () => {
    try {
      const [a, r] = await Promise.all([
        api.get<{ data: Alert[] }>('/fx/alerts'),
        api.get<{ data: Rule[] }>('/fx/auto-rules'),
      ]);
      setAlerts(a.data);
      setRules(r.data);
    } catch {
      setError(t('m.fx.loadFailed'));
    }
  }, [t]);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  async function addAlert() {
    setBusy('alert');
    setError(null);
    try {
      await api.post('/fx/alerts', {
        fromAsset: form.fromAsset,
        toAsset: form.toAsset,
        direction: form.direction,
        thresholdRate: form.thresholdRate,
      });
      await load();
    } catch {
      setError(t('m.al.addFailed'));
    } finally {
      setBusy(null);
    }
  }

  async function addRule() {
    setBusy('rule');
    setError(null);
    try {
      await api.post('/fx/auto-rules', {
        fromAsset: form.fromAsset,
        toAsset: form.toAsset,
        direction: form.direction,
        thresholdRate: form.thresholdRate,
        amount: form.amount,
      });
      await load();
    } catch {
      setError(t('m.ru.addFailed'));
    } finally {
      setBusy(null);
    }
  }

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
      await load();
    } catch {
      setError(t('error.generic'));
    }
  }

  if (!ready) return <PageLoading />;

  const inputCls = 'rounded-lg border border-border bg-bg px-3 py-2 text-sm text-text outline-none focus:border-primary';
  const dir = (d: 'above' | 'below') => t(d === 'above' ? 'm.al.above' : 'm.al.below');

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('m.fx.title')} back="/wallets" />
      <p className="-mt-4 text-sm text-muted">{t('m.fx.subtitle')}</p>

      <div className="glass mt-6 rounded-xl border border-border p-5 shadow-e1">
        <p className="text-xs font-bold uppercase tracking-wider text-muted">{t('m.fx.new')}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input value={form.fromAsset} onChange={(e) => setForm({ ...form, fromAsset: e.target.value.toUpperCase() })} className={`${inputCls} w-20`} aria-label={t('m.cv.from')} dir="ltr" />
          <span className="text-muted" aria-hidden>→</span>
          <input value={form.toAsset} onChange={(e) => setForm({ ...form, toAsset: e.target.value.toUpperCase() })} className={`${inputCls} w-20`} aria-label={t('m.cv.to')} dir="ltr" />
          <select value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value as 'above' | 'below' })} className={inputCls}>
            <option value="above">{t('m.al.above')}</option>
            <option value="below">{t('m.al.below')}</option>
          </select>
          <input value={form.thresholdRate} onChange={(e) => setForm({ ...form, thresholdRate: e.target.value.replace(/[^\d.]/g, '') })} className={`${inputCls} w-24`} aria-label={t('m.al.threshold')} dir="ltr" inputMode="decimal" />
          <span className="text-xs text-muted">{t('m.fx.amountForRule')}</span>
          <input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value.replace(/[^\d.]/g, '') })} className={`${inputCls} w-24`} aria-label={t('m.cv.amount')} dir="ltr" inputMode="decimal" />
        </div>
        {error && (
          <p role="alert" className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </p>
        )}
        <div className="mt-4 flex flex-wrap gap-3">
          <Button size="sm" loading={busy === 'alert'} onClick={() => void addAlert()}>
            <BellRing className="h-4 w-4" aria-hidden /> {t('m.al.add')}
          </Button>
          <Button size="sm" variant="outline" loading={busy === 'rule'} onClick={() => void addRule()}>
            <Repeat className="h-4 w-4" aria-hidden /> {t('m.fx.addRule')}
          </Button>
        </div>
      </div>

      <Section title={t('m.fx.alerts')}>
        {alerts === null ? (
          <div className="skeleton h-12 rounded-md" />
        ) : alerts.length === 0 ? (
          <p className="p-4 text-center text-sm text-muted">{t('m.al.none')}</p>
        ) : (
          alerts.map((a) => (
            <Row
              key={a.id}
              main={t('m.al.pair', { from: a.fromAsset, to: a.toAsset, direction: dir(a.direction), rate: a.thresholdRate })}
              sub={a.active ? t('m.al.active') : t('m.al.fired')}
              onDelete={() => void act(() => api.del(`/fx/alerts/${a.id}`))}
              deleteLabel={t('m.al.delete')}
            />
          ))
        )}
      </Section>

      <Section title={t('m.fx.rules')}>
        {rules === null ? (
          <div className="skeleton h-12 rounded-md" />
        ) : rules.length === 0 ? (
          <p className="p-4 text-center text-sm text-muted">{t('m.ru.none')}</p>
        ) : (
          rules.map((r) => (
            <Row
              key={r.id}
              main={t('m.ru.line', {
                from: r.fromAsset,
                to: r.toAsset,
                direction: dir(r.direction),
                rate: r.thresholdRate,
                amount: fmt((Number(r.amountMinor) / 100).toFixed(2)),
              })}
              sub={r.enabled ? t('m.ru.enabled') : t('m.ru.disabled')}
              extra={
                <button
                  onClick={() => void act(() => api.patch(`/fx/auto-rules/${r.id}`, { enabled: !r.enabled }))}
                  aria-pressed={r.enabled}
                  aria-label={t('m.ru.toggle')}
                  className={`rounded-full px-2.5 py-1 text-xs font-bold ${r.enabled ? 'bg-success/10 text-success' : 'bg-surface-2 text-muted'}`}
                >
                  {r.enabled ? t('m.ru.on') : t('m.ru.off')}
                </button>
              }
              onDelete={() => void act(() => api.del(`/fx/auto-rules/${r.id}`))}
              deleteLabel={t('m.ru.delete')}
            />
          ))
        )}
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <h2 className="mt-8 text-xs font-bold uppercase tracking-[0.12em] text-muted">{title}</h2>
      <div className="glass mt-3 divide-y divide-border rounded-lg border border-border">{children}</div>
    </>
  );
}

function Row({
  main,
  sub,
  extra,
  onDelete,
  deleteLabel,
}: {
  main: string;
  sub: string;
  extra?: React.ReactNode;
  onDelete: () => void;
  deleteLabel: string;
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-text">{main}</p>
        <p className="text-xs text-muted">{sub}</p>
      </div>
      {extra}
      <button onClick={onDelete} className="text-muted transition hover:text-danger" aria-label={deleteLabel}>
        <Trash2 className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}
