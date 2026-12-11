'use client';

import { Building2, Zap } from 'lucide-react';
import { etaLabel } from './shared';
import { cn } from '@/lib/cn';
import { railFits, type BankQuoteOption } from '@/lib/payments';
import { useT } from '@/lib/i18n';

/**
 * `RailSelector` (M03 §3) — instant versus wire, priced side by side.
 *
 * ## Both rails are always shown, including the unusable one
 *
 * Hiding an option the amount has outgrown leaves the user wondering why the
 * choice they made last week is gone. Showing it greyed, with the reason,
 * answers that before it is asked — and quietly teaches where the cap sits.
 */
export function RailSelector({
  options,
  value,
  onChange,
  asset,
  amount,
}: {
  options: BankQuoteOption[];
  value: 'instant' | 'wire' | null;
  onChange: (rail: 'instant' | 'wire') => void;
  asset: string;
  /** Needed to decide which rails can carry it — see `railFits`. */
  amount: string;
}) {
  const t = useT();
  return (
    <fieldset>
      <legend className="mb-3 text-sm font-medium">{t('p.rs.legend')}</legend>
      <div className="space-y-2">
        {options.map((o) => {
          const Icon = o.rail === 'instant' ? Zap : Building2;
          const active = value === o.rail;
          // The server prices every rail and states each one's ceiling; whether
          // *this* amount fits is derived here. It used to read `o.available`,
          // a field the API has never sent — so every rail was permanently
          // disabled and the transfer could not be sent at all.
          const fits = railFits(o, amount);
          return (
            <label
              key={o.rail}
              className={cn(
                'flex cursor-pointer items-center gap-3 rounded-lg border p-4 transition-all',
                !fits && 'cursor-not-allowed opacity-55',
                active
                  ? 'border-primary bg-primary/6 ring-2 ring-primary/25'
                  : 'border-border hover:bg-surface-2',
              )}
            >
              <input
                type="radio"
                name="rail"
                value={o.rail}
                checked={active}
                disabled={!fits}
                onChange={() => onChange(o.rail)}
                className="sr-only"
              />
              <span
                className={cn(
                  'grid h-10 w-10 shrink-0 place-items-center rounded-full',
                  active ? 'bg-primary text-primary-fg' : 'bg-surface-2',
                )}
              >
                <Icon className="h-5 w-5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-medium">
                  {o.rail === 'instant' ? t('p.rs.instant') : t('p.rs.wire')}
                </span>
                <span className="block text-sm text-muted">
                  {fits
                    ? t('p.rs.arrives', { eta: etaLabel(o.etaSeconds) })
                    : t('p.rs.over', { max: o.maxUsd, asset })}
                </span>
              </span>
              <span className="shrink-0 text-end">
                {/* "No fee" rather than "0.00": the absence of a charge is worth
                    saying in words, not leaving as a number to interpret. */}
                <span className="block text-sm font-semibold tabular-nums">
                  {Number(o.fee) === 0 ? t('p.rs.noFee') : `${o.fee} ${asset}`}
                </span>
                <span className="block text-xs text-muted tabular-nums">{t('p.rs.total', { total: o.total })}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
