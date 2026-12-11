'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { BellRing, Trash2, TrendingUp } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

interface Alert {
  id: string;
  fromAsset: string;
  toAsset: string;
  direction: 'above' | 'below';
  thresholdRate: string;
  active: boolean;
}

/** Web #25 — rate alerts: be notified when a pair crosses a threshold (M02). */
function AlertsInner() {
  const t = useT();
  const qp = useSearchParams();
  const { ready } = useRequireAuth();
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    fromAsset: qp.get('from') ?? 'USD',
    toAsset: qp.get('to') ?? 'PKR',
    direction: 'above' as 'above' | 'below',
    thresholdRate: qp.get('rate') ?? '280',
  });

  const load = useCallback(async () => {
    try {
      const a = await api.get<{ data: Alert[] }>('/fx/alerts');
      setAlerts(a.data);
    } catch {
      setError(t('m.al.loadFailed'));
    }
  }, [t]);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      await api.post('/fx/alerts', {
        fromAsset: form.fromAsset.toUpperCase(),
        toAsset: form.toAsset.toUpperCase(),
        direction: form.direction,
        thresholdRate: form.thresholdRate,
      });
      await load();
    } catch {
      setError(t('m.al.addFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    try {
      await api.del(`/fx/alerts/${id}`);
      await load();
    } catch {
      setError(t('error.generic'));
    }
  }

  if (!ready) return <PageLoading />;
  const inputCls = 'rounded-lg border border-border bg-bg px-3 py-2 text-sm text-text outline-none focus:border-primary';

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('m.al.title')} back="/fx/rates" />
      <p className="-mt-4 text-sm text-muted">{t('m.al.subtitle')}</p>

      <div className="glass mt-6 rounded-xl border border-border p-5 shadow-e1">
        <div className="flex flex-wrap items-center gap-2">
          <input value={form.fromAsset} onChange={(e) => setForm({ ...form, fromAsset: e.target.value.toUpperCase() })} className={`${inputCls} w-20`} aria-label={t('m.cv.from')} dir="ltr" />
          <span className="text-muted" aria-hidden>→</span>
          <input value={form.toAsset} onChange={(e) => setForm({ ...form, toAsset: e.target.value.toUpperCase() })} className={`${inputCls} w-20`} aria-label={t('m.cv.to')} dir="ltr" />
          <select value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value as 'above' | 'below' })} className={inputCls}>
            <option value="above">{t('m.al.above')}</option>
            <option value="below">{t('m.al.below')}</option>
          </select>
          <input value={form.thresholdRate} onChange={(e) => setForm({ ...form, thresholdRate: e.target.value.replace(/[^\d.]/g, '') })} className={`${inputCls} w-28`} aria-label={t('m.al.threshold')} dir="ltr" inputMode="decimal" />
          <Button size="sm" loading={busy} onClick={() => void add()}>
            <BellRing className="h-4 w-4" aria-hidden /> {t('m.al.add')}
          </Button>
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
      </div>

      <div className="glass mt-4 divide-y divide-border rounded-lg border border-border">
        {alerts === null ? (
          <div className="skeleton m-2 h-12 rounded-md" />
        ) : alerts.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted">{t('m.al.none')}</p>
        ) : (
          alerts.map((a) => (
            <div key={a.id} className="flex items-center gap-3 px-4 py-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                <TrendingUp className="h-4 w-4" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-text">
                  {t('m.al.pair', {
                    from: a.fromAsset,
                    to: a.toAsset,
                    direction: t(a.direction === 'above' ? 'm.al.above' : 'm.al.below'),
                    rate: a.thresholdRate,
                  })}
                </p>
                <p className="text-xs text-muted">{a.active ? t('m.al.active') : t('m.al.fired')}</p>
              </div>
              <button onClick={() => void remove(a.id)} className="text-muted transition hover:text-danger" aria-label={t('m.al.delete')}>
                <Trash2 className="h-4 w-4" aria-hidden />
              </button>
            </div>
          ))
        )}
      </div>

      <p className="mt-6 text-center text-sm text-muted">
        {t('m.al.rulesPrompt')}{' '}
        <Link href="/convert/rules" className="font-medium text-primary hover:underline">
          {t('m.al.rulesLink')}
        </Link>
      </p>
    </div>
  );
}

export default function AlertsPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <AlertsInner />
    </Suspense>
  );
}
