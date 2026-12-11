'use client';

import { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { RefreshCw, Scale, CheckCircle2, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useT, type MessageKey } from '@/lib/i18n';
import { en } from '@/lib/i18n/en';
import { useFmt } from '@/lib/use-fmt';

interface Posting {
  id: string;
  accountCode: string;
  asset: string;
  direction: 'DR' | 'CR';
  amountMinor: string;
}
interface Entry {
  id: string;
  type: string;
  idempotencyKey: string;
  createdAt: string;
  postings: Posting[];
}
interface Invariant {
  ok: boolean;
  checkedAt: string;
  drift: Array<{ asset: string; delta: string }>;
}

export default function LedgerExplorerPage() {
  const t = useT();
  const fmt = useFmt();
  /** The wallet screen's name for an entry type, or the raw type when it has none. */
  const typeLabel = (ty: string) => {
    const key = `m.d.type.${ty}`;
    return key in en ? t(key as MessageKey) : ty;
  };
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [invariant, setInvariant] = useState<Invariant | null>(null);
  const [type, setType] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [e, inv] = await Promise.all([
        api.get<{ data: Entry[] }>(`/ledger/entries?limit=30${type ? `&type=${type}` : ''}`),
        api.get<Invariant>('/ledger/invariant'),
      ]);
      setEntries(e.data);
      setInvariant(inv);
      setError(null);
    } catch {
      setError(t('o.lg.loadFailed'));
    }
  }, [type, t]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="mx-auto max-w-5xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-text">{t('o.lg.title')}</h1>
          <p className="mt-1 text-sm text-muted">{t('o.lg.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={type}
            onChange={(e) => setType(e.target.value)}
            aria-label={t('o.lg.type')}
            className="rounded-lg border border-border bg-bg px-3 py-2 text-sm text-text outline-none focus:border-primary"
          >
            <option value="">{t('o.lg.allTypes')}</option>
            {['demo_funding', 'fx_convert_out', 'fx_convert_in', 'p2p_transfer', 'fee', 'hold', 'release'].map((ty) => (
              <option key={ty} value={ty}>
                {typeLabel(ty)}
              </option>
            ))}
          </select>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="h-4 w-4" aria-hidden /> {t('o.lg.refresh')}
          </Button>
        </div>
      </div>

      {invariant && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className={`mt-5 flex items-center gap-3 rounded-lg border p-4 ${
            invariant.ok ? 'border-success/30 bg-success/10' : 'border-danger/40 bg-danger/10'
          }`}
        >
          {invariant.ok ? (
            <CheckCircle2 className="h-5 w-5 text-success" aria-hidden />
          ) : (
            <AlertTriangle className="h-5 w-5 text-danger" aria-hidden />
          )}
          <div>
            <p className={`text-sm font-bold ${invariant.ok ? 'text-success' : 'text-danger'}`}>
              {invariant.ok ? t('o.lg.ok') : t('o.lg.drift', { drift: JSON.stringify(invariant.drift) })}
            </p>
            <p className="text-xs text-muted">{t('o.lg.checked', { when: fmt.time(invariant.checkedAt) })}</p>
          </div>
          <Scale className="ms-auto h-5 w-5 text-muted" aria-hidden />
        </motion.div>
      )}

      {error && <p className="mt-4 text-sm text-danger">{error}</p>}

      <div className="mt-5 space-y-3">
        {entries === null
          ? [0, 1, 2].map((i) => <div key={i} className="skeleton h-24 rounded-lg" />)
          : entries.map((e, i) => (
              <motion.div
                key={e.id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i * 0.03, 0.3) }}
                className="rounded-lg border border-border bg-surface p-4 shadow-e1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-bold text-primary">
                      {typeLabel(e.type)}
                    </span>
                    <span className="font-mono text-xs text-muted">{e.id.slice(0, 8)}</span>
                  </div>
                  <span className="text-xs text-muted">{fmt.dateTime(e.createdAt)}</span>
                </div>
                <table className="mt-3 w-full text-start text-xs">
                  <thead>
                    <tr className="text-muted">
                      <th className="pb-1 text-start font-semibold">{t('o.lg.account')}</th>
                      <th className="pb-1 text-start font-semibold">{t('o.lg.asset')}</th>
                      <th className="pb-1 text-end font-semibold">{t('o.lg.debit')}</th>
                      <th className="pb-1 text-end font-semibold">{t('o.lg.credit')}</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono" dir="ltr">
                    {e.postings.map((p) => (
                      <tr key={p.id} className="border-t border-border/60">
                        <td className="max-w-[280px] truncate py-1.5 pe-2" title={p.accountCode}>
                          {p.accountCode}
                        </td>
                        <td className="py-1.5 pe-2">{p.asset}</td>
                        <td className="py-1.5 text-end text-danger">
                          {p.direction === 'DR' ? Number(p.amountMinor).toLocaleString('en-US') : ''}
                        </td>
                        <td className="py-1.5 text-end text-success">
                          {p.direction === 'CR' ? Number(p.amountMinor).toLocaleString('en-US') : ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </motion.div>
            ))}
        {entries !== null && entries.length === 0 && (
          <p className="rounded-lg border border-border bg-surface p-8 text-center text-sm text-muted">
            {t('o.lg.none')}
          </p>
        )}
      </div>
    </div>
  );
}
