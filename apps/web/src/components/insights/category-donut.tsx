'use client';

import { useId, useMemo, useState } from 'react';
import { cn } from '@/lib/cn';
import { useDirection } from '@/lib/direction';
import { useT } from '@/lib/i18n';

/**
 * CategoryDonut — where the money went (screen 17, screen 56).
 *
 * ## Why a donut, given every chart critic's opinion of them
 *
 * The objection to pie and donut charts is that humans compare angles badly.
 * That objection is about *ranking* — and ranking is exactly what the legend
 * beside this chart does, in sorted order, with the numbers written out. The
 * donut is here for the one thing it does better than a bar chart: showing that
 * the slices are parts of a single whole, which is the entire point of "where
 * did my month go".
 *
 * So the arc carries the gestalt and the list carries the data. Neither is
 * decoration; neither is load-bearing alone.
 *
 * ## The long tail is a slice, not fifty slivers
 *
 * Past `maxSlices` everything is folded into "Other". Forty-one categories at
 * 0.3% each produce a ring of hairlines that cannot be hovered, cannot be
 * distinguished, and cannot be read — the chart equivalent of shouting.
 */
export interface DonutSlice {
  id: string;
  label: string;
  /** Major units, already absolute (spend is positive here). */
  value: number;
  /** Token-backed CSS colour, e.g. `var(--color-primary)`. */
  color: string;
}

export interface CategoryDonutProps {
  slices: DonutSlice[];
  asset: string;
  size?: number;
  maxSlices?: number;
  className?: string;
  emptyLabel?: string;
  /** Called with a slice id, or null when the centre/"Other" is chosen. */
  onSelect?: (id: string | null) => void;
}

const OTHER_ID = '__other__';

export function CategoryDonut({
  slices,
  asset,
  size = 200,
  maxSlices = 7,
  className,
  emptyLabel,
  onSelect,
}: CategoryDonutProps) {
  const t = useT();
  const { locale } = useDirection();
  const tag = locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
  const titleId = useId();
  const [active, setActive] = useState<string | null>(null);

  const model = useMemo(() => {
    const positive = slices.filter((s) => s.value > 0).sort((a, b) => b.value - a.value);
    if (positive.length === 0) return null;

    const head = positive.slice(0, maxSlices);
    const tail = positive.slice(maxSlices);
    const folded: DonutSlice[] =
      tail.length > 0
        ? [
            ...head,
            {
              id: OTHER_ID,
              label: t('p.dn.other', { count: tail.length }),
              value: tail.reduce((sum, s) => sum + s.value, 0),
              color: 'var(--color-text-muted)',
            },
          ]
        : head;

    const total = folded.reduce((sum, s) => sum + s.value, 0);
    const r = size / 2 - 10;
    const circumference = 2 * Math.PI * r;

    let offset = 0;
    const arcs = folded.map((s) => {
      const fraction = s.value / total;
      const arc = {
        ...s,
        fraction,
        // `strokeDasharray` + a negative `strokeDashoffset` walks the ring.
        dash: fraction * circumference,
        gap: circumference,
        offset: -offset * circumference,
      };
      offset += fraction;
      return arc;
    });

    return { arcs, total, r, circumference };
  }, [slices, maxSlices, size, t]);

  if (!model) {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center rounded-xl border border-dashed border-border p-8 text-center',
          className,
        )}
      >
        <p className="text-sm text-muted">{emptyLabel ?? t('p.dn.empty')}</p>
      </div>
    );
  }

  const { arcs, total, r } = model;
  const shown = arcs.find((a) => a.id === active) ?? null;
  const stroke = Math.max(14, Math.round(size * 0.13));

  const fmt = (n: number) =>
    n.toLocaleString(tag, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const summary = t('p.dn.summary', {
    total: fmt(total),
    asset,
    parts: arcs.map((a) => `${a.label}: ${Math.round(a.fraction * 100)}%`).join(locale === 'ur' ? '، ' : ', '),
  });

  const choose = (id: string | null) => {
    setActive(id);
    onSelect?.(id === OTHER_ID ? null : id);
  };

  return (
    <div className={cn('flex flex-col gap-6 sm:flex-row sm:items-center', className)}>
      <div className="relative mx-auto shrink-0" style={{ width: size, height: size }}>
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          role="img"
          aria-labelledby={titleId}
          className="-rotate-90"
        >
          <title id={titleId}>{summary}</title>
          {arcs.map((a) => (
            <circle
              key={a.id}
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={a.color}
              strokeWidth={active === a.id ? stroke + 5 : stroke}
              strokeDasharray={`${a.dash} ${a.gap}`}
              strokeDashoffset={a.offset}
              className="cursor-pointer transition-[stroke-width,opacity] duration-200"
              opacity={active && active !== a.id ? 0.35 : 1}
              onMouseEnter={() => setActive(a.id)}
              onMouseLeave={() => setActive(null)}
              onClick={() => choose(a.id)}
            />
          ))}
        </svg>

        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-[11px] font-medium uppercase tracking-wide text-muted">
            {shown ? shown.label : t('p.dn.total')}
          </span>
          <span className="text-lg font-bold tabular-nums text-text">
            {fmt(shown ? shown.value : total)}
          </span>
          <span className="text-[11px] text-muted">
            {shown ? `${Math.round(shown.fraction * 100)}% · ${asset}` : asset}
          </span>
        </div>
      </div>

      {/*
        The legend is a real list of buttons, not a decorative key: it is how a
        keyboard user reaches every slice, and how anyone reads the numbers.
      */}
      <ul className="flex min-w-0 flex-1 flex-col gap-1" aria-label={t('p.dn.categories')}>
        {arcs.map((a) => (
          <li key={a.id}>
            <button
              type="button"
              onFocus={() => setActive(a.id)}
              onBlur={() => setActive(null)}
              onMouseEnter={() => setActive(a.id)}
              onMouseLeave={() => setActive(null)}
              onClick={() => choose(a.id)}
              aria-pressed={active === a.id}
              className={cn(
                'flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-start transition-colors',
                'hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                active === a.id && 'bg-surface-2',
              )}
            >
              <span
                aria-hidden
                className="size-3 shrink-0 rounded-sm"
                style={{ background: a.color }}
              />
              <span className="min-w-0 flex-1 truncate text-sm text-text">{a.label}</span>
              <span className="shrink-0 text-sm font-medium tabular-nums text-text">
                {fmt(a.value)}
              </span>
              <span className="w-10 shrink-0 text-end text-xs tabular-nums text-muted">
                {Math.round(a.fraction * 100)}%
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
