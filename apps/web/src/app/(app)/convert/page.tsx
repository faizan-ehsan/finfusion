'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft, ArrowDownUp, CheckCircle2, ArrowRight } from 'lucide-react';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { AmountInput, AssetSelect, RateLockTimer, FeeBreakdown } from '@/components/money';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { api, ApiError } from '@/lib/api';
import { useWallets, fmt, type FxQuote } from '@/lib/money';
import { useT } from '@/lib/i18n';

interface ConvertResult {
  from: { asset: string; amount: string };
  to: { asset: string; amount: string };
  fee: { asset: string; amount: string };
  rate: string;
}

/** Web #23 — convert between currencies at a 30-second locked rate (M02). */
export default function ConvertPage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { wallets, reload } = useWallets();
  const [fromAsset, setFromAsset] = useState('USD');
  const [toAsset, setToAsset] = useState('PKR');
  const [amount, setAmount] = useState('100');
  const [quote, setQuote] = useState<FxQuote | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<'quote' | 'convert' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConvertResult | null>(null);

  // Options come from the wallet list; memoized so AssetSelect isn't handed a
  // fresh array on every keystroke.
  const assetOptions = useMemo(
    () => (wallets ?? []).map((w) => ({ code: w.asset, name: w.name, type: w.type })),
    [wallets],
  );
  const fromWallet = wallets?.find((w) => w.asset === fromAsset);
  const toWallet = wallets?.find((w) => w.asset === toAsset);
  const fromScale = fromWallet?.scale ?? 2;
  const toScale = toWallet?.scale ?? 2;

  /** Any change to the inputs invalidates the locked rate. */
  function resetQuote() {
    setQuote(null);
    setExpired(false);
  }

  async function getQuote() {
    setBusy('quote');
    setError(null);
    resetQuote();
    try {
      const q = await api.post<FxQuote>('/fx/quote', { fromAsset, toAsset, amount });
      setQuote(q);
    } catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : t('m.cv.quoteFailed'));
    } finally {
      setBusy(null);
    }
  }

  async function convert() {
    if (!quote) return;
    setBusy('convert');
    setError(null);
    try {
      const r = await api.post<ConvertResult & { status: string }>(
        '/fx/convert',
        { quoteId: quote.id },
        true,
        { 'idempotency-key': `web-convert-${quote.id}` },
      );
      setResult(r);
      resetQuote();
      void reload();
    } catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : t('m.cv.failed'));
      if (e instanceof ApiError && e.status === 409) resetQuote(); // expired/used
    } finally {
      setBusy(null);
    }
  }

  function swap() {
    resetQuote();
    setFromAsset(toAsset);
    setToAsset(fromAsset);
  }

  if (!ready) return <PageLoading />;

  return (
    <div className="mx-auto max-w-xl px-4 py-8">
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

      <motion.h1
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        className="mt-6 font-display text-3xl font-extrabold tracking-tight"
      >
        <span className="text-gradient">{t('m.cv.title')}</span>
      </motion.h1>
      <p className="mt-1 text-sm text-muted">{t('m.cv.subtitle')}</p>
      <Link href="/convert/rules" className="mt-1 inline-block text-sm text-primary hover:underline">
        {t('m.cv.rules')}
      </Link>

      <AnimatePresence mode="wait">
        {result ? (
          <motion.div
            key="receipt"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            className="glass mt-6 rounded-xl border border-border p-8 text-center shadow-e2"
          >
            <div className="mx-auto grid h-16 w-16 place-items-center rounded-2xl bg-success/10 text-success">
              <CheckCircle2 className="h-9 w-9" />
            </div>
            <h2 className="mt-4 text-xl font-bold text-text">{t('m.cv.done')}</h2>
            <p className="mt-2 text-sm text-muted" dir="ltr">
              {fmt(result.from.amount, 8)} {result.from.asset} → {fmt(result.to.amount, 8)}{' '}
              {result.to.asset}
            </p>
            <p className="mt-1 text-xs text-muted">
              {t('m.cv.doneFee', { amount: fmt(result.fee.amount, 8), asset: result.fee.asset, rate: Number(result.rate).toFixed(6) })}
            </p>
            <div className="mt-6 flex justify-center gap-3">
              <Button onClick={() => setResult(null)}>{t('m.cv.again')}</Button>
              <Link href="/wallets">
                <Button variant="outline">
                  {t('m.cv.viewWallets')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                </Button>
              </Link>
            </div>
          </motion.div>
        ) : (

          <motion.div key="form" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
            <div className="glass mt-6 rounded-xl border border-border p-6 shadow-e1">
              <div className="flex gap-2">
                <AssetSelect
                  label={t('m.cv.from')}
                  value={fromAsset}
                  options={assetOptions}
                  onChange={(code) => { setFromAsset(code); resetQuote(); }}
                  className="w-32 shrink-0"
                />
                <AmountInput
                  label={t('m.cv.amount')}
                  value={amount}
                  scale={fromScale}
                  asset={fromAsset}
                  onChange={(v) => { setAmount(v); resetQuote(); }}
                  className="flex-1"
                  hint={fromWallet ? t('m.cv.balance', { amount: fmt(fromWallet.available, fromScale), asset: fromAsset }) : undefined}
                  action={
                    fromWallet
                      ? { label: t('m.cv.max'), onClick: () => { setAmount(fromWallet.available); resetQuote(); } }
                      : undefined
                  }
                />
              </div>

              <div className="my-3 flex justify-center">
                <button
                  onClick={swap}
                  className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface text-primary transition hover:rotate-180 hover:border-primary"
                  style={{ transitionDuration: '300ms' }}
                  aria-label={t('m.cv.swap')}
                >
                  <ArrowDownUp className="h-4 w-4" />
                </button>
              </div>

              <AssetSelect
                label={t('m.cv.to')}
                value={toAsset}
                options={assetOptions}
                disabledCodes={[fromAsset]}
                onChange={(code) => { setToAsset(code); resetQuote(); }}
                className="w-32"
              />

              <AnimatePresence>
                {quote && !expired && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    className="overflow-hidden"
                  >
                    <div className="mt-4 space-y-3">
                      <RateLockTimer
                        expiresAt={quote.expiresAt}
                        ttlSeconds={quote.ttlSeconds}
                        onExpire={() => setExpired(true)}
                      />
                      <FeeBreakdown
                        rate={{ from: quote.fromAsset, to: quote.toAsset, value: Number(quote.rate).toFixed(6) }}
                        lines={[
                          { label: t('m.cv.youSend'), value: `${fmt(quote.fromAmount, fromScale)} ${quote.fromAsset}` },
                          { label: t('m.cv.converted'), value: `${fmt(quote.grossToAmount, toScale)} ${quote.toAsset}` },
                          {
                            label: t('m.cv.fee'),
                            hint: t('m.cv.spread', { percent: quote.spreadBps / 100 }),
                            value: `${fmt(quote.fee, toScale)} ${quote.toAsset}`,
                            deduction: true,
                          },
                        ]}
                        total={{ label: t('m.cv.youGet'), value: fmt(quote.netToAmount, toScale), asset: quote.toAsset }}
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {quote && expired && (
                <p className="mt-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
                  {t('m.cv.expired')}
                </p>
              )}
              {error && (
                <p role="alert" className="mt-4 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                  {error}
                </p>
              )}

              <div className="mt-5">
                {!quote || expired ? (
                  <Button block size="lg" loading={busy === 'quote'} onClick={() => void getQuote()} disabled={!amount || Number(amount) <= 0}>
                    {t('m.cv.getRate')}
                  </Button>
                ) : (
                  <Button block size="lg" variant="gradient" loading={busy === 'convert'} onClick={() => void convert()}>
                    {t('m.cv.confirm', { amount: fmt(quote.netToAmount, toScale), asset: quote.toAsset })}
                  </Button>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
