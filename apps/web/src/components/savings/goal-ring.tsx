'use client';

import { useId } from 'react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * GoalRing — how far a savings pocket has come (screens 54, 55).
 *
 * A ring rather than a bar because a pocket card is square and a goal is a
 * proportion, not a distance. Hand-rolled SVG for the same reasons
 * `HistoryChart` gives: no charting dependency, design tokens inherited
 * directly, and the maths is one `strokeDasharray`.
 *
 * ## It is decoration, and the number is not
 *
 * The percentage is rendered as text in the middle and the ring is
 * `aria-hidden`. A screen-reader user hears "62% of 5,000.00 USD saved" from the
 * label; a sighted user reads the same words in the centre. Nobody has to infer
 * a value from an arc — which is the failure mode of every progress ring that
 * treats its label as optional.
 *
 * ## Over-goal keeps going
 *
 * Past 100% the ring completes and the copy says how far over. Clamping the
 * *number* at 100 would hide that somebody has saved more than they set out to,
 * which is the one piece of good news this component can carry.
 */
export interface GoalRingProps {
  /** Saved so far, in major units. */
  saved: number;
  /** The target, in major units. `null` for a pocket with no goal set. */
  goal: number | null;
  asset: string;
  size?: number;
  className?: string;
  /** Rendered inside the ring instead of the percentage, when supplied. */
  centreLabel?: string;
  /**
   * Progress 0–100, used instead of `saved / goal`.
   *
   * Two callers need this. The savings service already computes `progress` and
   * caps it, so a goal pocket should show the server's number rather than a
   * second opinion computed in the browser. And a **term deposit** has no goal
   * at all — its ring shows time elapsed toward maturity, which `saved / goal`
   * cannot express.
   */
  percent?: number | null;
  /** Replaces the generated screen-reader summary when `percent` is supplied. */
  summary?: string;
}

export function GoalRing({
  saved,
  goal,
  asset,
  size = 96,
  className,
  centreLabel,
  percent,
  summary: summaryOverride,
}: GoalRingProps) {
  const t = useT();
  const titleId = useId();
  const stroke = Math.max(6, Math.round(size * 0.09));
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;

  const pct =
    percent !== undefined && percent !== null
      ? percent
      : goal && goal > 0
        ? (saved / goal) * 100
        : null;
  // The arc is clamped because a ring cannot show 140%; the text is not.
  const arc = pct === null ? 0 : Math.min(pct, 100);
  const dash = (arc / 100) * circumference;

  const summary =
    summaryOverride ??
    (pct === null
      ? t('p.gr.savedNoGoal', { amount: saved.toLocaleString('en-US'), asset })
      : goal && goal > 0
        ? t('p.gr.savedOf', { percent: Math.round(pct), goal: goal.toLocaleString('en-US'), asset })
        : t('p.gr.complete', { percent: Math.round(pct) }));

  return (
    <div className={cn('relative inline-flex items-center justify-center', className)}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-labelledby={titleId}
        /*
         * `-rotate-90` starts the arc at twelve o'clock. Not mirrored for RTL:
         * a progress ring reads as elapsed-versus-remaining, and clock direction
         * is the same in both scripts — flipping it would make an Urdu user's
         * ring run backwards against every other timer they have seen.
         */
        className="-rotate-90"
      >
        <title id={titleId}>{summary}</title>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={stroke}
          className="text-border"
        />
        {pct !== null && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${dash} ${circumference}`}
            className={cn(
              'transition-[stroke-dasharray] duration-700 ease-out',
              pct >= 100 ? 'text-success' : 'text-primary',
            )}
          />
        )}
      </svg>

      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        {centreLabel ? (
          <span className="text-xs font-semibold tabular-nums">{centreLabel}</span>
        ) : pct === null ? (
          <span className="text-[10px] font-medium text-muted">{t('p.gr.noGoal')}</span>
        ) : (
          <span
            className={cn(
              'text-sm font-bold tabular-nums',
              pct >= 100 ? 'text-success' : 'text-text',
            )}
          >
            {Math.round(pct)}%
          </span>
        )}
      </div>
    </div>
  );
}
