'use client';

/**
 * FeeBreakdown (M02 §3) — what the user actually receives, and why.
 *
 * Regulatory-style disclosure: the rate, the gross, every deduction, and the
 * net on a highlighted final row. Nothing is rounded here — the caller passes
 * already-formatted major-unit strings computed from minor units server-side.
 */
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

export interface FeeLine {
  label: string;
  value: string;
  /** Renders in danger colour with a leading minus. */
  deduction?: boolean;
  hint?: string;
}

export interface FeeBreakdownProps {
  rate?: { from: string; to: string; value: string };
  lines: FeeLine[];
  total: { label: string; value: string; asset: string };
  className?: string;
}

export function FeeBreakdown({ rate, lines, total, className }: FeeBreakdownProps) {
  const t = useT();
  return (
    <dl
      className={cn('rounded-lg border border-border bg-surface-2/50 px-4 py-3 text-sm', className)}
    >
      {rate && (
        <div className="flex items-baseline justify-between gap-3 py-1">
          <dt className="text-muted">{t('m.cv.rate')}</dt>
          <dd className="tabular-nums font-medium text-text" dir="ltr">
            1 {rate.from} = {rate.value} {rate.to}
          </dd>
        </div>
      )}
      {lines.map((l) => (
        <div key={l.label} className="flex items-baseline justify-between gap-3 py-1">
          <dt className="text-muted">
            {l.label}
            {l.hint && <span className="ms-1 text-xs text-muted/70">({l.hint})</span>}
          </dt>
          <dd dir="ltr" className={cn('tabular-nums font-medium', l.deduction ? 'text-danger' : 'text-text')}>
            {l.deduction ? '−' : ''}
            {l.value}
          </dd>
        </div>
      ))}
      <div className="mt-2 flex items-baseline justify-between gap-3 border-t border-border pt-2">
        <dt className="font-semibold text-text">{total.label}</dt>
        <dd dir="ltr" className="tabular-nums font-display text-lg font-extrabold text-text">
          {total.value} <span className="text-sm font-bold text-muted">{total.asset}</span>
        </dd>
      </div>
    </dl>
  );
}
