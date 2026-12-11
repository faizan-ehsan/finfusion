'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { ShieldCheck, RefreshCw, CheckCircle2, ChevronRight, Inbox } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

interface QueueCase {
  id: string;
  userId: string;
  type?: string | null;
  targetTier: string;
  status: string;
  riskScore: number | null;
  submittedAt: string | null;
  /** The business a KYB case verifies (M06). */
  subjectName?: string | null;
}

/** Shared review queue. `kind` filters personal (KYC) vs business (KYB) cases. */
export function CaseQueue({
  kind,
  detailBase,
  title,
  subtitle,
}: {
  kind: 'KYC' | 'KYB';
  detailBase: string;
  title: string;
  subtitle: string;
}) {
  const t = useT();
  const [rows, setRows] = useState<QueueCase[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ data: QueueCase[] }>('/admin/kyc/queue');
      const filtered = r.data.filter((c) =>
        kind === 'KYB' ? c.type === 'business' : c.type !== 'business',
      );
      setRows(filtered);
    } catch {
      setError(t('o.q.loadFailed'));
    }
  }, [kind, t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="mx-auto max-w-4xl">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-text">{title}</h1>
          <p className="mt-1 text-sm text-muted">{subtitle}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className="h-4 w-4" aria-hidden /> {t('o.q.refresh')}
        </Button>
      </div>

      <div className="mt-6 rounded-lg border border-border bg-surface shadow-e1">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3 text-sm font-semibold text-text">
          <Inbox className="h-4 w-4 text-muted" aria-hidden /> {t('o.q.awaiting')}
          <span className="ms-auto rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted">{rows?.length ?? 0}</span>
        </div>
        <div className="divide-y divide-border">
          {error ? (
            <p className="px-4 py-6 text-sm text-danger">{error}</p>
          ) : rows === null ? (
            [0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3">
                <div className="h-9 w-9 animate-pulse rounded-lg bg-surface-2" />
                <div className="flex-1 space-y-1.5">
                  <div className="h-3 w-1/3 animate-pulse rounded bg-surface-2" />
                  <div className="h-2.5 w-1/4 animate-pulse rounded bg-surface-2" />
                </div>
              </div>
            ))
          ) : rows.length === 0 ? (
            <div className="px-4 py-12 text-center text-sm text-muted">
              <CheckCircle2 className="mx-auto mb-2 h-6 w-6 text-success" aria-hidden />
              {t(kind === 'KYB' ? 'o.q.clearKyb' : 'o.q.clearKyc')}
            </div>
          ) : (
            rows.map((c, i) => (
              <motion.div key={c.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}>
                <Link
                  href={`${detailBase}/${c.id}`}
                  className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2"
                >
                  <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                    <ShieldCheck className="h-4 w-4" aria-hidden />
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-text">
                      {c.subjectName ?? t('o.q.case', { id: c.id.slice(0, 8) })}
                    </p>
                    <p className="truncate text-xs text-muted">
                      {c.subjectName
                        ? t('o.q.business', { id: c.id.slice(0, 8), owner: c.userId.slice(0, 8) })
                        : t('o.q.personal', { tier: c.targetTier.toUpperCase(), user: c.userId.slice(0, 8) })}
                    </p>
                  </div>
                  {c.riskScore != null && (
                    <span
                      aria-label={t('o.q.risk', { score: c.riskScore })}
                      className={`ms-auto rounded-full px-2 py-0.5 text-xs font-semibold ${
                        c.riskScore >= 70
                          ? 'bg-danger/10 text-danger'
                          : c.riskScore >= 40
                            ? 'bg-warning/10 text-warning'
                            : 'bg-success/10 text-success'
                      }`}
                    >
                      {c.riskScore}
                    </span>
                  )}
                  <ChevronRight className="h-4 w-4 text-muted rtl:rotate-180" aria-hidden />
                </Link>
              </motion.div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
