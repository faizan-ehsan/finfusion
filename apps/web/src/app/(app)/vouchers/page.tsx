'use client';

import { useState } from 'react';
import { AlertTriangle, Gift, Ticket } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  CopyField,
  EmptyState,
  ErrorState,
  RowSkeleton,
  StatusPill,
  formatDateTime,
} from '@/components/pay/shared';
import {
  useBuyVoucher,
  useRedeemVoucher,
  useVoucherDenominations,
  useVouchers,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { Voucher } from '@/lib/payments-ii';

/**
 * `/vouchers` — buy a voucher or redeem one (web screen 42).
 *
 * ## The code is shown once, and the screen says so before it is bought
 *
 * `Voucher.code` is returned **only** on the purchase response — never stored
 * client-side, never in the list, never in a receipt. That is a deliberate
 * property of the service, and it makes the moment after purchase the only
 * chance to capture it.
 *
 * So the warning appears *before* the buy button, not after the code. A caution
 * printed underneath something irreversible is a caution nobody acts on. After
 * purchase the code sits in a `CopyField` with a persistent banner, and it does
 * not disappear on a re-render — dismissing it is an explicit act.
 */
export default function VouchersPage() {
  const t = useT();
  const { page, isLoading, error, refetch } = useVouchers();
  const { denominations } = useVoucherDenominations();
  const buy = useBuyVoucher();
  const redeem = useRedeemVoucher();

  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [bought, setBought] = useState<Voucher | null>(null);
  const [buyError, setBuyError] = useState<string | null>(null);

  const [code, setCode] = useState('');
  const [redeemed, setRedeemed] = useState<Voucher | null>(null);
  const [redeemError, setRedeemError] = useState<string | null>(null);

  const purchase = () => {
    setBuyError(null);
    buy.mutate(
      { asset: 'PKR', amount, note: note || undefined },
      {
        onSuccess: (v) => {
          setBought(v);
          setAmount('');
          setNote('');
        },
        onError: (e) =>
          setBuyError(e instanceof ApiError ? e.message : t('voucher.buyFailed')),
      },
    );
  };

  const submitCode = () => {
    setRedeemError(null);
    redeem.mutate(code.trim(), {
      onSuccess: (v) => {
        setRedeemed(v);
        setCode('');
      },
      onError: (e) =>
        setRedeemError(e instanceof ApiError ? e.message : t('voucher.redeemFailed')),
    });
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('voucher.title')} />

      {/* --- The one-time code ------------------------------------------- */}
      {bought?.code && (
        <div className="mb-6 rounded-xl border border-accent/40 bg-accent/10 p-4 animate-scale-in">
          <p className="flex items-start gap-2 text-sm font-semibold text-text">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden />
            {t('voucher.copyNow')}
          </p>
          <p className="mt-1 text-xs text-muted">
            {t('voucher.notStored')}
          </p>
          <div className="mt-3">
            <CopyField label={t('voucher.code')} value={bought.code} />
          </div>
          <p className="mt-2 text-xs text-muted">
            {t('voucher.worthLine', {
              amount: `${Number(bought.amount).toLocaleString()} ${bought.asset}`,
              date: formatDateTime(bought.expiresAt),
            })}
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="mt-3"
            onClick={() => setBought(null)}
          >
            {t('voucher.saved')}
          </Button>
        </div>
      )}

      {/* --- Buy ---------------------------------------------------------- */}
      <section className="mb-6 rounded-xl border border-border bg-surface p-4 shadow-e1">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-text">
          <Gift className="h-4 w-4 text-accent" aria-hidden /> {t('voucher.buy')}
        </h2>
        <p className="mt-1 text-xs text-muted">
          {t('voucher.buyHint')}
        </p>

        {denominations && denominations.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {denominations.map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setAmount(String(d))}
                aria-pressed={amount === String(d)}
                className={cn(
                  'rounded-full border px-3 py-1.5 text-sm font-medium tabular-nums transition-colors',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  amount === String(d)
                    ? 'border-primary bg-primary text-primary-fg'
                    : 'border-border bg-surface text-text hover:bg-surface-2',
                )}
              >
                {d.toLocaleString()}
              </button>
            ))}
          </div>
        )}

        <div className="mt-3 flex flex-col gap-3">
          <Field
            label={t('donate.amount')}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal"
          />
          <Field
            label={t('voucher.message')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            hint={t('voucher.messageHint')}
            maxLength={80}
          />
        </div>

        {buyError && (
          <p role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {buyError}
          </p>
        )}

        <p className="mt-3 flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-xs text-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {t('voucher.warnOnce')}
        </p>

        <Button block className="mt-3" disabled={!amount || buy.isPending} onClick={purchase}>
          {buy.isPending ? t('voucher.buying') : t('voucher.buyAction')}
        </Button>
      </section>

      {/* --- Redeem ------------------------------------------------------- */}
      <section className="mb-6 rounded-xl border border-border bg-surface p-4 shadow-e1">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-text">
          <Ticket className="h-4 w-4 text-primary" aria-hidden /> {t('voucher.redeem')}
        </h2>

        {redeemed && (
          <p role="status" className="mt-2 rounded-lg bg-success/10 px-3 py-2 text-sm text-success">
            {t('voucher.redeemed', {
              amount: `${Number(redeemed.amount).toLocaleString()} ${redeemed.asset}`,
            })}
            {redeemed.note && <span className="block text-xs">“{redeemed.note}”</span>}
          </p>
        )}

        <form
          className="mt-3 flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submitCode();
          }}
        >
          <Field
            label={t('voucher.code')}
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            className="flex-1 font-mono"
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" disabled={!code.trim() || redeem.isPending}>
            {redeem.isPending ? t('voucher.redeeming') : t('voucher.redeemAction')}
          </Button>
        </form>

        {redeemError && (
          <p role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {redeemError}
          </p>
        )}
      </section>

      {/* --- History ------------------------------------------------------ */}
      <h2 className="mb-3 text-sm font-semibold text-text">{t('voucher.yours')}</h2>

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={3} />}

      {page?.data.length === 0 && (
        <EmptyState
          icon={Ticket}
          title={t('voucher.none')}
          body={t('voucher.noneBody')}
        />
      )}

      {page && page.data.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
          {page.data.map((v) => (
            <li key={v.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate font-mono text-sm text-text">{v.codePrefix}••••</p>
                <p className="text-xs text-muted">
                  {v.redeemedAt
                    ? `Redeemed ${formatDateTime(v.redeemedAt)}`
                    : `Expires ${formatDateTime(v.expiresAt)}`}
                  {v.note && ` · “${v.note}”`}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <span className="text-sm font-semibold tabular-nums text-text">
                  {Number(v.amount).toLocaleString()} {v.asset}
                </span>
                <StatusPill status={v.status} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
