'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { RefreshCw, BellPlus, TrendingUp, TrendingDown } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

interface Row {
  from: string;
  to: string;
  rate: string;
  spreadBps: number;
  changePct: number;
  spark: number[];
}

const BASES = ['USD', 'EUR', 'PKR', 'BTC'];

/** Web #24 — live mid-market rates against a base, with a sparkline and a way to set an alert (M02). */
export default function LiveRatesPage() {
  const t = useT();
  const { ready } = useRequireAuth();
  const [base, setBase] = useState('USD');
  const [rows, setRows] = useState<Row[] | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ data: Row[] }>(`/fx/rate-board?base=${base}`);
      setRows(r.data);
    } catch {
      setRows([]);
    }
  }, [base]);

  useEffect(() => {
    if (!ready) return;
    void load();
    const timer = setInterval(() => void load(), 15000); // live refresh
    return () => clearInterval(timer);
  }, [ready, load]);

  if (!ready) return <PageLoading />;

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <PageHeader title={t('m.rt.title')} back="/convert" />
      <div className="-mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">{t('m.rt.subtitle', { base })}</p>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-border p-0.5" role="radiogroup" aria-label={t('m.rt.base')}>
            {BASES.map((b) => (
              <button
                key={b}
                role="radio"
                aria-checked={base === b}
                onClick={() => setBase(b)}
                className={`rounded-md px-3 py-1.5 text-sm font-semibold transition ${
                  base === b ? 'bg-primary text-primary-fg' : 'text-muted hover:text-text'
                }`}
              >
                {b}
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} aria-label={t('m.rt.refresh')}>
            <RefreshCw className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      </div>

      <div className="glass mt-5 divide-y divide-border rounded-lg border border-border">
        {rows === null
          ? [0, 1, 2, 3, 4].map((i) => <div key={i} className="skeleton m-2 h-12 rounded-md" />)
          : rows.map((r, i) => <RateRow key={r.from} r={r} i={i} base={base} />)}
      </div>
    </div>
  );
}

function Sparkline({ points, up }: { points: number[]; up: boolean }) {
  if (points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  const w = 88;
  const h = 28;
  const d = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = h - ((p - min) / range) * h;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="shrink-0" aria-hidden>
      <path d={d} fill="none" stroke={up ? 'var(--color-success)' : 'var(--color-danger)'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function RateRow({ r, i, base }: { r: Row; i: number; base: string }) {
  const t = useT();
  const up = r.changePct >= 0;
  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(i * 0.03, 0.3) }}
      className="flex items-center gap-4 px-4 py-3"
    >
      <div className="w-24 shrink-0">
        <p className="font-semibold text-text" dir="ltr">
          {r.from}
          <span className="text-muted">/{base}</span>
        </p>
        <p className="text-[11px] text-muted">{t('m.rt.spread', { percent: r.spreadBps / 100 })}</p>
      </div>
      <Sparkline points={r.spark} up={up} />
      <div className="ms-auto text-end" dir="ltr">
        <p className="font-display font-bold text-text">{Number(r.rate).toLocaleString('en-US', { maximumFractionDigits: 6 })}</p>
        <p className={`inline-flex items-center gap-0.5 text-xs font-semibold ${up ? 'text-success' : 'text-danger'}`}>
          {up ? <TrendingUp className="h-3 w-3" aria-hidden /> : <TrendingDown className="h-3 w-3" aria-hidden />}
          {up ? '+' : ''}
          {r.changePct}%
        </p>
      </div>
      <Link
        href={`/fx/alerts?from=${r.from}&to=${base}&rate=${Number(r.rate).toFixed(4)}`}
        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted transition hover:bg-primary/10 hover:text-primary"
        title={t('m.rt.alert')}
        aria-label={t('m.rt.alert')}
      >
        <BellPlus className="h-4 w-4" aria-hidden />
      </Link>
    </motion.div>
  );
}
