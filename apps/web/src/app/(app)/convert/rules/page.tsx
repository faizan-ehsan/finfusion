'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Repeat, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { fmt } from '@/lib/money';

interface Rule {
  id: string;
  fromAsset: string;
  toAsset: string;
  direction: 'above' | 'below';
  thresholdRate: string;
  amountMinor: string;
  enabled: boolean;
}

/** Web #26 — auto-convert rules: when a rate crosses a trigger, convert (M02). */
export default function AutoConvertRulesPage() {
  const t = useT();
  const { ready } = useRequireAuth();
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ fromAsset: 'USD', toAsset: 'PKR', direction: 'above' as 'above' | 'below', thresholdRate: '285', amount: '100' });

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ data: Rule[] }>('/fx/auto-rules');
      setRules(r.data);
    } catch {
      setError(t('m.ru.loadFailed'));
    }
  }, [t]);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      await api.post('/fx/auto-rules', {
        fromAsset: form.fromAsset.toUpperCase(),
        toAsset: form.toAsset.toUpperCase(),
        direction: form.direction,
        thresholdRate: form.thresholdRate,
        amount: form.amount,
      });
      await load();
    } catch {
      setError(t('m.ru.addFailed'));
    } finally {
      setBusy(false);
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
      <PageHeader title={t('m.ru.title')} back="/convert" />
      <p className="-mt-4 text-sm text-muted">{t('m.ru.subtitle')}</p>

      <div className="glass mt-6 rounded-xl border border-border p-5 shadow-e1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted">{t('m.ru.when')}</span>
          <input value={form.fromAsset} onChange={(e) => setForm({ ...form, fromAsset: e.target.value.toUpperCase() })} className={`${inputCls} w-20`} aria-label={t('m.cv.from')} dir="ltr" />
          <span className="text-muted" aria-hidden>→</span>
          <input value={form.toAsset} onChange={(e) => setForm({ ...form, toAsset: e.target.value.toUpperCase() })} className={`${inputCls} w-20`} aria-label={t('m.cv.to')} dir="ltr" />
          <select value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value as 'above' | 'below' })} className={inputCls}>
            <option value="above">{t('m.al.above')}</option>
            <option value="below">{t('m.al.below')}</option>
          </select>
          <input value={form.thresholdRate} onChange={(e) => setForm({ ...form, thresholdRate: e.target.value.replace(/[^\d.]/g, '') })} className={`${inputCls} w-24`} aria-label={t('m.al.threshold')} dir="ltr" inputMode="decimal" />
          <span className="text-sm text-muted">{t('m.ru.convert')}</span>
          <input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value.replace(/[^\d.]/g, '') })} className={`${inputCls} w-24`} aria-label={t('m.cv.amount')} dir="ltr" inputMode="decimal" />
          <Button size="sm" loading={busy} onClick={() => void add()}>
            <Repeat className="h-4 w-4" aria-hidden /> {t('m.ru.add')}
          </Button>
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
      </div>

      <div className="glass mt-4 divide-y divide-border rounded-lg border border-border">
        {rules === null ? (
          <div className="skeleton m-2 h-12 rounded-md" />
        ) : rules.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted">{t('m.ru.none')}</p>
        ) : (
          rules.map((r) => (
            <div key={r.id} className="flex items-center gap-3 px-4 py-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-violet/10 text-violet">
                <Repeat className="h-4 w-4" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-text">
                  {t('m.ru.line', {
                    from: r.fromAsset,
                    to: r.toAsset,
                    direction: dir(r.direction),
                    rate: r.thresholdRate,
                    amount: fmt((Number(r.amountMinor) / 100).toFixed(2)),
                  })}
                </p>
                <p className="text-xs text-muted">{r.enabled ? t('m.ru.enabled') : t('m.ru.disabled')}</p>
              </div>
              <button
                onClick={() => void act(() => api.patch(`/fx/auto-rules/${r.id}`, { enabled: !r.enabled }))}
                aria-pressed={r.enabled}
                aria-label={t('m.ru.toggle')}
                className={`rounded-full px-2.5 py-1 text-xs font-bold ${r.enabled ? 'bg-success/10 text-success' : 'bg-surface-2 text-muted'}`}
              >
                {r.enabled ? t('m.ru.on') : t('m.ru.off')}
              </button>
              <button onClick={() => void act(() => api.del(`/fx/auto-rules/${r.id}`))} className="text-muted transition hover:text-danger" aria-label={t('m.ru.delete')}>
                <Trash2 className="h-4 w-4" aria-hidden />
              </button>
            </div>
          ))
        )}
      </div>

      <p className="mt-6 text-center text-sm text-muted">
        {t('m.ru.alertsPrompt')}{' '}
        <Link href="/fx/alerts" className="font-medium text-primary hover:underline">
          {t('m.ru.alertsLink')}
        </Link>
      </p>
    </div>
  );
}
