'use client';

import { useEffect, useState } from 'react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';
import type { DeliveryMethod, QuoteOption } from '@/lib/payments-ii';

/**
 * QuoteComparison — the three delivery options, side by side (screen 44).
 *
 * ## The comparison is the product
 *
 * Remittance is where users are most routinely misled, by quoting a low fee
 * against a bad rate. So every option shows **all four** numbers — fee, rate,
 * spread against mid-market, and what actually arrives — and the one that is
 * compared on is `receiveAmount`, because that is the only number the recipient
 * experiences.
 *
 * The mid-market rate and our spread are printed even though no regulation
 * requires it. A product that hides its spread is relying on the user not
 * knowing to look.
 *
 * ## Unavailable options stay visible
 *
 * A corridor where cash pickup is down renders the card greyed with the reason,
 * rather than hiding it. Silently dropping an option the user expected reads as
 * a missing feature; showing it as temporarily unavailable reads as the truth.
 *
 * ## Quotes expire, and the UI says so out loud
 *
 * A quote is a held rate. When it lapses the card is not silently stale — the
 * countdown turns urgent under a minute and `onExpire` lets the screen re-quote.
 * Letting a user confirm against an expired rate produces a "the amount changed"
 * support ticket every single time.
 */
export interface QuoteComparisonProps {
  options: QuoteOption[];
  sendAsset: string;
  receiveAsset: string;
  selected: string | null;
  onSelect: (quoteId: string) => void;
  onExpire?: () => void;
  className?: string;
}

/**
 * Message **keys**, not copy.
 *
 * This table used to hold the English directly — while `en.ts` already had
 * `remit.deliveryWallet`, `remit.deliveryBank` and `remit.deliveryCash` with the
 * identical strings. The P4.10 translation pass wrote the dictionary entries and
 * missed the table, so a screen that reads as translated was rendering three
 * hardcoded labels next to translated ones.
 *
 * It survived the first `scan-untranslated.mjs` run because that scanner only
 * matched JSX attributes (`label="…"`), not object literals (`label: '…'`).
 * Widening it found these on the first pass, which is the argument for widening
 * a measurement rather than trusting a zero.
 */
const DELIVERY: Record<DeliveryMethod, { label: MessageKey; blurb: MessageKey }> = {
  wallet: { label: 'remit.deliveryWallet', blurb: 'remit.deliveryWalletBlurb' },
  bank: { label: 'remit.deliveryBank', blurb: 'remit.deliveryBankBlurb' },
  cash_pickup: { label: 'remit.deliveryCash', blurb: 'remit.deliveryCashBlurb' },
};

const fmt = (v: string) =>
  Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** In the reader's language (Phase 0–7 sweep: this printed "About 2 hours" in Urdu). */
function eta(minutes: number, t: ReturnType<typeof useT>): string {
  if (minutes < 60) return t('remit.eta.minutes', { count: minutes });
  const h = Math.round(minutes / 60);
  if (h < 24) return h === 1 ? t('remit.eta.hour') : t('remit.eta.hours', { count: h });
  const d = Math.round(h / 24);
  return d === 1 ? t('remit.eta.day') : t('remit.eta.days', { count: d });
}

/**
 * Seconds until the earliest quote lapses.
 *
 * One timer for the whole group rather than one per card: they are issued
 * together and expire together, and three intervals ticking in lockstep is
 * three times the re-renders for one number.
 */
function useCountdown(expiresAt: string | undefined, onExpire?: () => void) {
  const [left, setLeft] = useState<number | null>(null);

  useEffect(() => {
    if (!expiresAt) {
      setLeft(null);
      return;
    }
    const target = new Date(expiresAt).getTime();
    const tick = () => {
      const s = Math.max(0, Math.round((target - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) onExpire?.();
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
    // `onExpire` is deliberately not a dependency: a caller passing an inline
    // arrow would otherwise tear down and rebuild the interval every render,
    // which resets the countdown to its full value once a second forever.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiresAt]);

  return left;
}

export function QuoteComparison({
  options,
  sendAsset,
  receiveAsset,
  selected,
  onSelect,
  onExpire,
  className,
}: QuoteComparisonProps) {
  const t = useT();
  const live = options.filter((o) => o.available);
  const soonest = live.map((o) => o.expiresAt).sort()[0];
  const secondsLeft = useCountdown(soonest, onExpire);
  const expired = secondsLeft === 0;

  // The best option by what arrives, which is the only comparison that matters.
  const best = live.reduce<QuoteOption | null>(
    (acc, o) => (acc === null || Number(o.receiveAmount) > Number(acc.receiveAmount) ? o : acc),
    null,
  );

  if (options.length === 0) {
    return (
      <div className={cn('rounded-xl border border-dashed border-border p-8 text-center', className)}>
        <p className="text-sm font-medium text-text">{t('remit.noOptions')}</p>
        <p className="mt-1 text-sm text-muted">{t('remit.noOptionsBody')}</p>
      </div>
    );
  }

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      {secondsLeft !== null && (
        <p
          aria-live="polite"
          className={cn(
            'text-xs font-medium',
            expired ? 'text-danger' : secondsLeft < 60 ? 'text-warning' : 'text-muted',
          )}
        >
          {expired
            ? t('remit.ratesExpired')
            : t('remit.ratesHeld', { time: `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}` })}
        </p>
      )}

      <ul className="grid gap-3 md:grid-cols-3" role="radiogroup" aria-label={t('remit.howReceived')}>
        {options.map((o, i) => {
          const meta = DELIVERY[o.delivery];
          const isSelected = selected === o.quoteId;
          const isBest = best?.quoteId === o.quoteId && live.length > 1;
          const disabled = !o.available || expired;

          return (
            <li key={o.quoteId}>
              <button
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={disabled}
                onClick={() => onSelect(o.quoteId)}
                className={cn(
                  'relative flex h-full w-full flex-col gap-3 rounded-xl border p-4 text-start transition-all duration-200 animate-fade-up',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  isSelected
                    ? 'border-primary bg-primary/5 shadow-e2'
                    : 'border-border bg-surface shadow-e1',
                  !disabled && !isSelected && 'hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-e2',
                  disabled && 'cursor-not-allowed opacity-55',
                )}
                style={{ animationDelay: `${i * 60}ms` }}
              >
                {isBest && !disabled && (
                  <span className="absolute -top-2 end-3 rounded-full bg-success px-2 py-0.5 text-[10px] font-semibold text-white shadow-e1">
                    {t('remit.bestValue')}
                  </span>
                )}

                <div>
                  <p className="text-sm font-semibold text-text">{t(meta.label)}</p>
                  <p className="text-xs text-muted">{t(meta.blurb)}</p>
                </div>

                {!o.available ? (
                  <p className="rounded-lg bg-surface-2 px-2 py-1.5 text-xs text-muted">
                    {t('remit.unavailable')}
                  </p>
                ) : (
                  <>
                    <div>
                      <p className="text-[11px] uppercase tracking-wide text-muted">{t('money.theyReceive')}</p>
                      <p className="text-xl font-bold tabular-nums text-text">
                        {fmt(o.receiveAmount)}{' '}
                        <span className="text-sm font-medium text-muted">{receiveAsset}</span>
                      </p>
                    </div>

                    <dl className="mt-auto space-y-1 border-t border-border pt-3 text-xs">
                      <Line label={t('money.youSend')} value={`${fmt(o.sendAmount)} ${sendAsset}`} />
                      <Line
                        label={t('money.fee')}
                        value={Number(o.fee) > 0 ? `${fmt(o.fee)} ${sendAsset}` : t('p.x.free')}
                      />
                      <Line label={t('remit.rate')} value={`1 ${sendAsset} = ${fmt(o.rate)} ${receiveAsset}`} />
                      <Line
                        label={t('remit.midMarket')}
                        value={`${fmt(o.midRate)} · +${(o.spreadBps / 100).toFixed(2)}%`}
                        muted
                      />
                      <Line label={t('remit.arrives')} value={eta(o.estimatedMinutes, t)} />
                    </dl>
                  </>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Line({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-muted">{label}</dt>
      <dd className={cn('tabular-nums', muted ? 'text-muted' : 'font-medium text-text')}>{value}</dd>
    </div>
  );
}
