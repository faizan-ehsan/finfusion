'use client';

import { useId, useMemo, useState } from 'react';
import { cn } from '@/lib/cn';
import { useDirection } from '@/lib/direction';
import { useT } from '@/lib/i18n';

/**
 * CashflowChart — money in against money out, by month (screens 17, 56).
 *
 * Paired bars rather than a stacked pair or a net line. A net line answers
 * "did I save this month" and hides *why*; stacking money-in on money-out
 * implies they sum to something, which they do not. Two bars side by side let
 * the eye do the subtraction, and the net is printed underneath in words for
 * the people who want it stated.
 *
 * Baseline at zero, always. A truncated y-axis makes a 3% swing look like a
 * collapse, which on a page about somebody's actual money is not a stylistic
 * choice — it is a false statement.
 */
export interface CashflowMonthPoint {
  /** `YYYY-MM`. */
  period: string;
  /** Major units, positive. */
  inflow: number;
  /** Major units, positive. */
  outflow: number;
}

export interface CashflowChartProps {
  months: CashflowMonthPoint[];
  asset: string;
  height?: number;
  className?: string;
  emptyLabel?: string;
}

const W = 640;

export function CashflowChart({
  months,
  asset,
  height = 220,
  className,
  emptyLabel,
}: CashflowChartProps) {
  const t = useT();
  const { locale } = useDirection();
  const tag = locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
  const titleId = useId();
  const [hover, setHover] = useState<number | null>(null);

  const model = useMemo(() => {
    if (months.length === 0) return null;
    const peak = Math.max(...months.flatMap((m) => [m.inflow, m.outflow]), 1);
    const padTop = 16;
    const padBottom = 28;
    const plot = height - padTop - padBottom;
    const slot = W / months.length;
    const barW = Math.min(22, (slot - 12) / 2);

    return months.map((m, i) => {
      const centre = slot * i + slot / 2;
      const h = (v: number) => Math.max(2, (v / peak) * plot);
      return {
        ...m,
        i,
        net: m.inflow - m.outflow,
        inX: centre - barW - 2,
        outX: centre + 2,
        inH: h(m.inflow),
        outH: h(m.outflow),
        barW,
        centre,
        baseY: padTop + plot,
      };
    });
  }, [months, height]);

  if (!model) {
    return (
      <div
        className={cn(
          'flex items-center justify-center rounded-xl border border-dashed border-border p-8 text-center',
          className,
        )}
      >
        <p className="text-sm text-muted">{emptyLabel ?? t('p.cc.empty')}</p>
      </div>
    );
  }

  const fmt = (n: number) =>
    n.toLocaleString(tag, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const label = (period: string) => {
    const [y, m] = period.split('-');
    const d = new Date(Number(y), Number(m) - 1, 1);
    return d.toLocaleDateString(tag, { month: 'short' });
  };

  const summary = t('p.cc.summary', {
    asset,
    months: model
      .map((m) => t('p.cc.month', { month: label(m.period), in: fmt(m.inflow), out: fmt(m.outflow) }))
      .join('. '),
  });

  const active = hover === null ? null : model[hover];
  const baseY = model[0].baseY;

  return (
    <div className={cn('w-full', className)}>
      <div className="mb-3 flex items-center gap-4 text-xs">
        <span className="inline-flex items-center gap-1.5 text-muted">
          <span aria-hidden className="size-2.5 rounded-sm bg-success" /> {t('p.cc.in')}
        </span>
        <span className="inline-flex items-center gap-1.5 text-muted">
          <span aria-hidden className="size-2.5 rounded-sm bg-primary" /> {t('p.cc.out')}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-labelledby={titleId}
        preserveAspectRatio="none"
        className="overflow-visible"
      >
        <title id={titleId}>{summary}</title>

        <line
          x1={0}
          y1={baseY}
          x2={W}
          y2={baseY}
          stroke="currentColor"
          strokeWidth={1}
          className="text-border"
        />

        {model.map((m) => (
          <g
            key={m.period}
            onMouseEnter={() => setHover(m.i)}
            onMouseLeave={() => setHover(null)}
          >
            {/* A full-height hit area: hovering a 2px bar is not a real target. */}
            <rect
              x={m.centre - W / model.length / 2}
              y={0}
              width={W / model.length}
              height={height}
              fill="transparent"
            />
            <rect
              x={m.inX}
              y={baseY - m.inH}
              width={m.barW}
              height={m.inH}
              rx={3}
              className="fill-success transition-opacity duration-200"
              opacity={hover !== null && hover !== m.i ? 0.4 : 1}
            />
            <rect
              x={m.outX}
              y={baseY - m.outH}
              width={m.barW}
              height={m.outH}
              rx={3}
              className="fill-primary transition-opacity duration-200"
              opacity={hover !== null && hover !== m.i ? 0.4 : 1}
            />
            <text
              x={m.centre}
              y={height - 8}
              textAnchor="middle"
              className="fill-muted text-[11px]"
            >
              {label(m.period)}
            </text>
          </g>
        ))}
      </svg>

      {/*
        The readout sits below the chart rather than in a floating tooltip:
        tooltips are unreachable by keyboard and clipped on small screens, and
        this row is useful even at rest (it shows the latest month).
      */}
      <div className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg bg-surface-2 px-3 py-2 text-sm">
        {(() => {
          const m = active ?? model[model.length - 1];
          return (
            <>
              <span className="font-medium text-text">{label(m.period)}</span>
              <span className="text-success tabular-nums">+{fmt(m.inflow)}</span>
              <span className="text-primary tabular-nums">−{fmt(m.outflow)}</span>
              <span
                className={cn('ms-auto font-semibold tabular-nums', m.net >= 0 ? 'text-success' : 'text-danger')}
              >
                {t(m.net >= 0 ? 'p.cc.saved' : 'p.cc.over', { amount: fmt(Math.abs(m.net)), asset })}
              </span>
            </>
          );
        })()}
      </div>
    </div>
  );
}
