'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { ArrowLeft, ArrowUpDown, RefreshCw, Star, EyeOff, Eye, LineChart, Archive, RotateCcw } from 'lucide-react';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { PageLoading } from '@/components/ui/page-loading';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { BalanceCard, AssetSelect } from '@/components/money';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useWallets, walletCloseBlocker, type Wallet } from '@/lib/money';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { useT } from '@/lib/i18n';

interface Asset { code: string; name: string; type: string }

/** Web #20 — every wallet, net worth, open/close/primary (M02). */
export default function WalletsPage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { wallets, netWorthUsd, error, reload } = useWallets();
  const [hideZero, setHideZero] = useState(false);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState<Wallet | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Same mount race as /receive and the recipient picker: firing before the
  // session is restored gets a 401, and the silent catch turns that into an
  // empty asset list — which reads as "there are no currencies to open".
  const hydrated = useAuth((s) => s.hydrated);
  useEffect(() => {
    if (!hydrated) return;
    api.get<{ data: Asset[] }>('/assets').then((r) => setAssets(r.data)).catch(() => {});
  }, [hydrated]);

  async function setPrimary(asset: string) {
    await api.put('/wallets/primary', { asset });
    void reload();
  }
  async function openWallet(asset: string) {
    if (!asset) return;
    setOpening(true);
    setActionError(null);
    try {
      await api.post('/wallets', { asset });
      void reload();
    } catch (e) {
      setActionError(e instanceof ApiError && e.status < 500 ? e.message : t('m.w.openFailed'));
    } finally {
      setOpening(false);
    }
  }
  async function closeWallet(asset: string) {
    setActionError(null);
    try {
      await api.post(`/wallets/${asset}/close`);
      setClosing(null);
      void reload();
    } catch (e) {
      // The server is the authority here (it re-checks the balance), so surface
      // its message rather than guessing.
      setActionError(e instanceof ApiError && e.status < 500 ? e.message : t('m.w.closeFailed'));
      setClosing(null);
    }
  }

  if (!ready) return <PageLoading />;

  const all = wallets ?? [];
  const openWallets = all.filter((w) => w.status !== 'closed');
  const closedWallets = all.filter((w) => w.status === 'closed');
  const openCodes = new Set(all.map((w) => w.asset));
  const openable = assets.filter((a) => !openCodes.has(a.code));
  const shown = openWallets.filter((w) =>
    hideZero ? Number(w.available) + Number(w.held) + Number(w.pending) > 0 : true,
  );

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <header className="flex items-center justify-between">
        <button onClick={() => router.push('/home')} className="inline-flex items-center gap-1.5 text-sm text-muted transition hover:text-text">
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t('nav.home')}
        </button>
        <div className="flex items-center gap-2">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </header>

      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
        className="mt-6 rounded-xl bg-gradient-brand p-6 text-white shadow-glow"
      >
        <div className="flex items-center justify-between">
          <span className="text-sm text-white/80">{t('m.w.netWorth')}</span>
          <span className="rounded-full bg-gradient-gold px-2.5 py-0.5 text-[10px] font-extrabold tracking-wider text-accent-fg">{t('m.w.sandbox')}</span>
        </div>
        <p className="mt-1 font-display text-4xl font-extrabold tracking-tight">
          <span dir="ltr">{netWorthUsd === null ? '…' : `$${netWorthUsd}`}</span>
        </p>
        <div className="mt-4 flex flex-wrap gap-2.5">
          <Link href="/convert" className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25">
            <ArrowUpDown className="h-3.5 w-3.5" aria-hidden /> {t('m.w.convert')}
          </Link>
          <Link href="/fx/rates" className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25">
            <LineChart className="h-3.5 w-3.5" aria-hidden /> {t('m.w.rates')}
          </Link>
          <button onClick={() => void reload()} className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/15 px-4 py-2 text-xs font-semibold backdrop-blur transition hover:bg-white/25">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> {t('m.w.refresh')}
          </button>
        </div>
      </motion.div>

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xs font-bold uppercase tracking-[0.12em] text-muted">{t('m.w.yours')}</h1>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setHideZero((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-muted transition hover:text-text"
          >
            {hideZero ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {hideZero ? t('m.w.showAll') : t('m.w.hideZero')}
          </button>
          {openable.length > 0 && (
            <AssetSelect
              value=""
              onChange={(code) => void openWallet(code)}
              disabled={opening}
              options={[{ code: '', name: t('m.w.open') }, ...openable]}
              className="w-44"
            />
          )}
        </div>
      </div>
      {error && <p className="mt-3 text-sm text-danger">{t(error)}</p>}
      {actionError && (
        <p role="alert" className="mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
          {actionError}
        </p>
      )}

      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        {wallets === null
          ? [0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-28 rounded-lg" />)
          : shown.map((w, i) => (
              <WalletCard key={w.asset} w={w} i={i} onPrimary={setPrimary} onClose={setClosing} />
            ))}
      </div>

      {wallets !== null && shown.length === 0 && (
        <div className="glass mt-3 rounded-lg border border-border p-8 text-center text-sm text-muted">
          {hideZero ? t('m.w.allEmpty') : t('m.w.none')}
        </div>
      )}

      {closedWallets.length > 0 && (
        <>
          <p className="mt-10 text-xs font-bold uppercase tracking-[0.12em] text-muted">{t('m.w.closed')}</p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {closedWallets.map((w) => (
              <div
                key={w.asset}
                className="flex items-center gap-3 rounded-lg border border-dashed border-border px-4 py-3 opacity-75"
              >
                <span className="grid h-9 w-9 place-items-center rounded-lg bg-surface-2 text-sm font-bold text-muted">
                  {w.symbol.length <= 2 ? w.symbol : w.asset.slice(0, 2)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-text">{w.asset}</p>
                  <p className="truncate text-xs text-muted">{w.name}</p>
                </div>
                <button
                  onClick={() => void openWallet(w.asset)}
                  disabled={opening}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-semibold text-muted transition hover:text-text disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden /> {t('m.w.reopen')}
                </button>
              </div>
            ))}
          </div>
        </>
      )}

      <ConfirmDialog
        open={closing !== null}
        tone="danger"
        title={t('m.w.closeTitle', { asset: closing?.asset ?? '' })}
        description={t('m.w.closeBody', { asset: closing?.asset ?? '' })}
        confirmLabel={t('m.w.closeConfirm')}
        onConfirm={() => closeWallet(closing!.asset)}
        onCancel={() => setClosing(null)}
      />
    </div>
  );
}

/** Thin wrapper: BalanceCard renders the wallet, this adds the row's actions. */
function WalletCard({
  w,
  i,
  onPrimary,
  onClose,
}: {
  w: Wallet;
  i: number;
  onPrimary: (a: string) => void;
  onClose: (w: Wallet) => void;
}) {
  const t = useT();
  const blocker = walletCloseBlocker(w);
  return (
    <BalanceCard
      wallet={w}
      index={i}
      href={`/wallets/${w.asset}`}
      actions={
        <>
          <button
            onClick={() => onPrimary(w.asset)}
            className="rounded p-1 text-muted transition hover:text-accent"
            title={w.isPrimary ? t('m.w.primary') : t('m.w.setPrimary')}
            aria-label={w.isPrimary ? t('m.w.isPrimary', { asset: w.asset }) : t('m.w.makePrimary', { asset: w.asset })}
          >
            <Star className={`h-4 w-4 ${w.isPrimary ? 'fill-accent text-accent' : ''}`} />
          </button>
          <button
            onClick={() => onClose(w)}
            disabled={blocker !== null}
            // Explain the block on hover instead of hiding the control — a
            // disabled button with no reason is the worst of both worlds.
            title={blocker ? t(blocker) : t('m.w.closeAria', { asset: w.asset })}
            aria-label={t('m.w.closeAria', { asset: w.asset })}
            className="rounded p-1 text-muted opacity-0 transition hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:hover:text-muted"
          >
            <Archive className="h-4 w-4" />
          </button>
        </>
      }
    />
  );
}
