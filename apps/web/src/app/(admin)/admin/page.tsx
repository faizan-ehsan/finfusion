'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { ShieldCheck, Clock, ArrowRight, Activity } from 'lucide-react';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

interface KycCase {
  id: string;
  userId: string;
  targetTier: string;
  status: string;
  submittedAt: string | null;
}

export default function AdminDashboard() {
  const t = useT();
  const [queue, setQueue] = useState<KycCase[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ data: KycCase[] }>('/admin/kyc/queue')
      .then((r) => setQueue(r.data))
      .catch(() => setError(t('o.dash.loadFailed')));
  }, [t]);

  const pending = queue?.length ?? 0;

  return (
    <div className="mx-auto max-w-5xl">
      <div>
        <h1 className="text-2xl font-bold text-text">{t('o.dash.title')}</h1>
        <p className="mt-1 text-sm text-muted">
          {t('o.dash.subtitle')}
        </p>
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-3">
        <Stat
          icon={Clock}
          label={t('o.dash.awaiting')}
          value={queue === null ? '—' : String(pending)}
          tone="warning"
        />
        <Stat icon={ShieldCheck} label={t('o.dash.pipeline')} value={t('o.dash.live')} tone="success" />
        <Stat icon={Activity} label={t('o.dash.env')} value={t('o.dash.sandbox')} tone="primary" />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-6 rounded-lg border border-border bg-surface p-6 shadow-e1"
      >
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-text">{t('o.dash.queue')}</h2>
            <p className="mt-1 text-sm text-muted">
              {queue === null
                ? t('o.dash.loading')
                : pending === 0
                  ? t('o.dash.none')
                  : pending === 1
                    ? t('o.dash.one')
                    : t('o.dash.many', { count: pending })}
            </p>
          </div>
          <Link
            href="/admin/kyc"
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-fg shadow-e1 transition hover:brightness-110"
          >
            {t('o.dash.open')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
          </Link>
        </div>
        {error && (
          <p className="mt-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
            {error}
          </p>
        )}
      </motion.div>
    </div>
  );
}

function Stat({
  icon: Icon,
  label,
  value,
  tone,
}: {
  icon: typeof Clock;
  label: string;
  value: string;
  tone: 'warning' | 'success' | 'primary';
}) {
  const toneCls =
    tone === 'warning'
      ? 'bg-warning/10 text-warning'
      : tone === 'success'
        ? 'bg-success/10 text-success'
        : 'bg-primary/10 text-primary';
  return (
    <div className="rounded-lg border border-border bg-surface p-5 shadow-e1">
      <div className={`grid h-10 w-10 place-items-center rounded-xl ${toneCls}`}>
        <Icon className="h-5 w-5" aria-hidden />
      </div>
      <p className="mt-3 text-sm text-muted">{label}</p>
      <p className="mt-0.5 text-2xl font-bold text-text">{value}</p>
    </div>
  );
}
