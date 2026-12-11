'use client';

import { useId, useState } from 'react';
import { cn } from '@/lib/cn';
import { useDirection } from '@/lib/direction';

/**
 * The dashboard's charts — drawn as SVG here rather than pulled in from a chart
 * library, because there are two of them and each is a few dozen lines.
 *
 * Both carry their numbers as text for people who cannot see the shapes: the
 * bar chart has an `sr-only` table of every bar, and the split bar labels each
 * part with its figure. Colour is never the only carrier — bars are compared by
 * height and the split's parts are named.
 */

export interface Bar {
  /** What the bar is, as a person reads it: "12 Oct". */
  label: string;
  value: number;
  /** The value as it should be read: "1,250.00 USD". */
  display: string;
}

export function BarChart({ bars, caption, height = 180, valueHeader, labelHeader }: { bars: Bar[]; caption: string; height?: number; valueHeader: string; labelHeader: string }) {
  const { dir } = useDirection();
  const [hover, setHover] = useState<number | null>(null);
  const id = useId();
  const max = Math.max(...bars.map((b) => b.value), 0);
  const width = Math.max(bars.length * 14, 280);
  const gap = bars.length > 40 ? 2 : 4;
  const barW = width / bars.length - gap;
  const ordered = dir === 'rtl' ? [...bars].reverse() : bars;
  const shown = hover !== null ? ordered[hover] : null;
  const tickEvery = Math.max(1, Math.ceil(bars.length / 6));
  return (
    <figure aria-labelledby={`${id}-cap`} className="space-y-2">
      <figcaption id={`${id}-cap`} className="sr-only">
        {caption}
      </figcaption>
      <div className="flex h-5 items-center justify-end text-xs text-muted" aria-hidden>
        {shown ? (
          <span>
            <bdi>{shown.label}</bdi> · <bdi dir="ltr">{shown.display}</bdi>
          </span>
        ) : null}
      </div>
      <svg viewBox={`0 0 ${width} ${height + 18}`} className="h-auto w-full" role="img" aria-hidden onMouseLeave={() => setHover(null)}>
        <line x1={0} y1={height} x2={width} y2={height} className="stroke-border" strokeWidth={1} />
        {ordered.map((b, i) => {
          const h = max === 0 ? 0 : Math.max(b.value > 0 ? 2 : 0, (b.value / max) * (height - 8));
          const x = i * (barW + gap) + gap / 2;
          return (
            <g key={`${b.label}-${i}`} onMouseEnter={() => setHover(i)}>
              <rect x={x} y={0} width={barW + gap} height={height} fill="transparent" />
              <rect x={x} y={height - h} width={barW} height={h} rx={Math.min(3, barW / 2)} className={cn('transition-colors', hover === i ? 'fill-primary' : 'fill-primary/60')} />
              {i % tickEvery === 0 && (
                <text x={x + barW / 2} y={height + 14} textAnchor="middle" className="fill-muted text-[9px]">
                  {b.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <table className="sr-only">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{labelHeader}</th>
            <th scope="col">{valueHeader}</th>
          </tr>
        </thead>
        <tbody>
          {bars.map((b, i) => (
            <tr key={`${b.label}-${i}`}>
              <th scope="row">{b.label}</th>
              <td>{b.display}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

const PART_COLOURS = ['bg-primary', 'bg-success', 'bg-warning', 'bg-info', 'bg-danger', 'bg-muted'];

/** Parts of a whole — by method, by source — as one bar with each part named and figured below it. */
export function SplitBar({ parts, label }: { parts: Array<{ label: string; value: number; display: string }>; label: string }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (total === 0) return null;
  return (
    <div className="space-y-3">
      <div className="flex h-3 w-full overflow-hidden rounded-full bg-surface-2" role="img" aria-label={label}>
        {parts.map((p, i) => (
          <div key={p.label} className={cn('h-full', PART_COLOURS[i % PART_COLOURS.length])} style={{ width: `${(p.value / total) * 100}%` }} />
        ))}
      </div>
      <ul className="grid gap-2 sm:grid-cols-2">
        {parts.map((p, i) => (
          <li key={p.label} className="flex items-center justify-between gap-3 text-sm">
            <span className="flex items-center gap-2">
              <span className={cn('h-2.5 w-2.5 rounded-sm', PART_COLOURS[i % PART_COLOURS.length])} aria-hidden />
              {p.label}
            </span>
            <span className="text-muted">
              <bdi dir="ltr">{p.display}</bdi> · <bdi dir="ltr">{Math.round((p.value / total) * 100)}%</bdi>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
