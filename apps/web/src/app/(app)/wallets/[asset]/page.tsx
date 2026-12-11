'use client';

import { use, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { ArrowLeft, ArrowUpDown, ArrowDownLeft, ArrowUpRight, Archive, RotateCcw, Star } from 'lucide-react';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { PageLoading } from '@/components/ui/page-loading';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { VirtualList } from '@/components/ui/virtual-list';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { HistoryChart, toBalanceSeries } from '@/components/money';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useWallets, useWalletHistory, fmt, walletCloseBlocker, type HistoryRow } from '@/lib/money';
import { api, ApiError } from '@/lib/api';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';

/** Ledger entry types this screen names; anything newer reads as "Movement". */
const TYPES = new Set(['demo_funding', 'fx_convert_out', 'fx_convert_in', 'p2p_transfer', 'fee', 'hold', 'release']);

/** Web #21 — one wallet: balance, held/pending, history chart and ledger lines (M02). */
export default function WalletDetailPage({ params }: { params: Promise<{ asset: string }> }) {
  const t = useT();
  const { asset: rawAsset } = use(params);
  const asset = rawAsset.toUpperCase();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { wallets, reload } = useWallets();
  const { history } = useWalletHistory(asset);
  const wallet = wallets?.find((w) => w.asset === asset);
  const [confirmClose, setConfirmClose] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function act(fn: () => Promise<unknown>, fallback: MessageKey) {
    setActionError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setActionError(e instanceof ApiError && e.status < 500 ? e.message : t(fallback));
    } finally {
      setConfirmClose(false);
    }
  }

  if (!ready) return <PageLoading />;

  const scale = wallet?.type === 'crypto' ? 8 : 2;
  const closed = wallet?.status === 'closed';
  const blocker = wallet ? walletCloseBlocker(wallet) : 'state.loading';
  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <header className="flex items-center justify-between">
        <button
          onClick={() => router.push('/wallets')}
          className="inline-flex items-center gap-1.5 text-sm text-muted transition hover:text-text"
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t('m.w.title')}
        </button>
        <div className="flex items-center gap-2">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </header>

      <motion.div
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-6 rounded-xl bg-gradient-brand p-6 text-white shadow-glow"
      >
        <p className="text-sm text-white/80">{wallet?.name ?? asset}</p>
        <p className="mt-1 font-display text-4xl font-extrabold tracking-tight" dir="ltr">
          {wallet ? fmt(wallet.available, scale) : '…'} <span className="text-xl">{asset}</span>
        </p>
        <div className="mt-4 grid max-w-sm grid-cols-2 gap-2.5 text-center text-xs">
          <div className="rounded-lg border border-white/20 bg-white/15 px-3 py-2 backdrop-blur">
            <p className="text-white/70">{t('m.d.held')}</p>
            <p className="font-bold" dir="ltr">{wallet ? fmt(wallet.held, scale) : '…'}</p>
          </div>
          <div className="rounded-lg border border-white/20 bg-white/15 px-3 py-2 backdrop-blur">
            <p className="text-white/70">{t('m.d.pending')}</p>
            <p className="font-bold" dir="ltr">{wallet ? fmt(wallet.pending, scale) : '…'}</p>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link
            href="/convert"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25"
          >
            <ArrowUpDown className="h-3.5 w-3.5" aria-hidden /> {t('m.d.convert', { asset })}
          </Link>

          {/* M02 §2: open/close controls live on the wallet detail screen. */}
          {closed ? (
            <button
              onClick={() => void act(() => api.post('/wallets', { asset }), 'm.w.openFailed')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden /> {t('m.d.reopen')}
            </button>
          ) : (
            <>
              {wallet && !wallet.isPrimary && (
                <button
                  onClick={() => void act(() => api.put('/wallets/primary', { asset }), 'm.d.primaryFailed')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25"
                >
                  <Star className="h-3.5 w-3.5" aria-hidden /> {t('m.d.makePrimary')}
                </button>
              )}
              <button
                onClick={() => setConfirmClose(true)}
                disabled={blocker !== null}
                title={blocker ? t(blocker) : t('m.w.closeAria', { asset })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Archive className="h-3.5 w-3.5" aria-hidden /> {t('m.w.closeConfirm')}
              </button>
            </>
          )}
        </div>
        {closed && (
          <p className="mt-3 rounded-lg border border-white/25 bg-white/10 px-3 py-2 text-xs text-white/90">
            {t('m.d.closedNote', { asset })}
          </p>
        )}
        {!closed && blocker && (
          <p className="mt-3 text-xs text-white/70">{t(blocker)}</p>
        )}
      </motion.div>

      {actionError && (
        <p role="alert" className="mt-4 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
          {actionError}
        </p>
      )}

      <h2 className="mt-8 text-xs font-bold uppercase tracking-[0.12em] text-muted">{t('m.d.history')}</h2>
      <div className="glass mt-3 rounded-lg border border-border p-4">
        {history === null || !wallet ? (
          <div className="skeleton h-[140px] rounded-md" />
        ) : (
          <HistoryChart
            points={toBalanceSeries(history, wallet.available, wallet.scale)}
            asset={asset}
            scale={scale}
            emptyLabel={t('m.d.chartEmpty', { asset })}
          />
        )}
      </div>

      <h2 className="mt-8 text-xs font-bold uppercase tracking-[0.12em] text-muted">{t('m.d.activity')}</h2>
      <div className="glass mt-3 divide-y divide-border rounded-lg border border-border">
        {history === null ? (
          <div className="space-y-2 p-4">
            {[0, 1, 2].map((i) => <div key={i} className="skeleton h-10 rounded-md" />)}
          </div>
        ) : (
          <VirtualList
            items={history}
            itemHeight={64}
            height={520}
            className="divide-y divide-border"
            emptyState={<p className="p-8 text-center text-sm text-muted">{t('m.d.noActivity')}</p>}
            renderItem={(h) => <HistoryLine key={h.id} h={h} scale={wallet?.scale ?? 2} />}
          />
        )}
      </div>

      <ConfirmDialog
        open={confirmClose}
        tone="danger"
        title={t('m.w.closeTitle', { asset })}
        description={t('m.w.closeBody', { asset })}
        confirmLabel={t('m.w.closeConfirm')}
        onConfirm={() =>
          act(() => api.post(`/wallets/${asset}/close`), 'm.w.closeFailed')
        }
        onCancel={() => setConfirmClose(false)}
      />
    </div>
  );
}

function HistoryLine({ h, scale }: { h: HistoryRow; scale: number }) {
  const t = useT();
  const f = useFmt();
  const credit = h.direction === 'CR';
  const amountMajor = (Number(h.amountMinor) / 10 ** scale).toLocaleString('en-US', {
    maximumFractionDigits: scale,
  });
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span
        className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg ${
          credit ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'
        }`}
      >
        {credit ? <ArrowDownLeft className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-text">
          {t((TYPES.has(h.type) ? `m.d.type.${h.type}` : 'm.d.type.other') as MessageKey)}
          {h.sub !== 'AVAILABLE' && (
            <span className="ms-1.5 rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-bold text-muted">
              {h.sub}
            </span>
          )}
        </p>
        <p className="text-xs text-muted">{f.dateTime(h.createdAt)}</p>
      </div>
      <p dir="ltr" className={`text-sm font-bold ${credit ? 'text-success' : 'text-danger'}`}>
        {credit ? '+' : '−'}
        {amountMajor}
      </p>
    </div>
  );
}
