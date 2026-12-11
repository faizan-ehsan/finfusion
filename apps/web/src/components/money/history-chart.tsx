'use client';

/**
 * HistoryChart (M02 §2/§3) — balance history as an area chart.
 *
 * Hand-rolled SVG rather than a charting library: the web bundle stays free of
 * a ~100 kB dependency, it inherits the design tokens directly, and the shape
 * we need (one series, monotonic time axis) is a dozen lines of path maths.
 *
 * Accessibility: the chart is `img`-role with a text summary, and the same data
 * is always available as the activity list beneath it — the chart is an
 * enhancement, never the only way to read the numbers.
 */
import { useId, useMemo, useState } from 'react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

export interface HistoryPoint {
  /** Epoch milliseconds. */
  t: number;
  /** Balance in major units. */
  v: number;
}

export interface HistoryChartProps {
  points: HistoryPoint[];
  asset?: string;
  scale?: number;
  height?: number;
  className?: string;
  emptyLabel?: string;
}

const W = 600; // viewBox width; the SVG scales to its container

export function HistoryChart({
  points,
  asset,
  scale = 2,
  height = 140,
  className,
  emptyLabel,
}: HistoryChartProps) {
  const t = useT();
  const gradientId = useId();
  const [hover, setHover] = useState<number | null>(null);

  const model = useMemo(() => {
    if (points.length < 2) return null;
    const xs = points.map((p) => p.t);
    const ys = points.map((p) => p.v);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    // A flat series would divide by zero; give it a band so the line sits mid-height.
    const spanY = maxY - minY || Math.max(Math.abs(maxY), 1);
    const spanX = maxX - minX || 1;
    const pad = 8;

    const project = (p: HistoryPoint) => ({
      x: ((p.t - minX) / spanX) * W,
      y: height - pad - ((p.v - minY) / spanY) * (height - pad * 2),
    });

    const pts = points.map(project);
    const line = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
    const area = `${line} L${W},${height} L0,${height} Z`;
    return { pts, line, area, minY, maxY };
  }, [points, height]);

  const format = (v: number) =>
    v.toLocaleString('en-US', { maximumFractionDigits: scale > 4 ? 6 : scale });

  if (!model) {
    return (
      <div
        className={cn(
          'grid place-items-center rounded-lg border border-dashed border-border text-xs text-muted',
          className,
        )}
        style={{ height }}
      >
        {emptyLabel ?? t('m.chart.empty')}
      </div>
    );
  }

  const active = hover === null ? null : points[hover];

  return (
    <div className={cn('relative', className)}>
      <svg
        viewBox={`0 0 ${W} ${height}`}
        preserveAspectRatio="none"
        className="w-full"
        style={{ height }}
        role="img"
        aria-label={t('m.chart.aria', { min: format(model.minY), max: `${format(model.maxY)}${asset ? ` ${asset}` : ''}`, count: points.length })}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const ratio = (e.clientX - box.left) / box.width;
          setHover(Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1)))));
        }}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--color-primary)" stopOpacity="0.30" />
            <stop offset="100%" stopColor="var(--color-primary)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={model.area} fill={`url(#${gradientId})`} />
        <path
          d={model.line}
          fill="none"
          stroke="var(--color-primary)"
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        {hover !== null && model.pts[hover] && (
          <>
            <line
              x1={model.pts[hover].x}
              y1={0}
              x2={model.pts[hover].x}
              y2={height}
              stroke="var(--color-border)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
            <circle
              cx={model.pts[hover].x}
              cy={model.pts[hover].y}
              r={3.5}
              fill="var(--color-primary)"
              stroke="var(--color-surface)"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          </>
        )}
      </svg>

      {active && (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-between px-1 text-xs">
          <span className="rounded bg-surface px-1.5 py-0.5 font-semibold tabular-nums text-text shadow-e1">
            {format(active.v)} {asset}
          </span>
          <span className="rounded bg-surface px-1.5 py-0.5 text-muted shadow-e1">
            {new Date(active.t).toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })}
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * Turns the postings history (newest first, signed by direction) into a running
 * balance series ending at the current balance.
 *
 * Walks **backwards** from the known-good current balance rather than forwards
 * from zero: the history endpoint returns a recent window, so a forward walk
 * would start from the wrong base and every point would be wrong by a constant.
 */
export function toBalanceSeries(
  history: Array<{ direction: 'DR' | 'CR'; amountMinor: string; createdAt: string }>,
  currentAvailableMajor: string,
  scale: number,
): HistoryPoint[] {
  if (history.length === 0) return [];
  const divisor = 10 ** scale;
  let running = Number(currentAvailableMajor);
  const points: HistoryPoint[] = [{ t: Date.now(), v: running }];

  for (const h of history) {
    // On a user liability account CR increases the balance, DR decreases it.
    const delta = (Number(h.amountMinor) / divisor) * (h.direction === 'CR' ? 1 : -1);
    running -= delta; // undo this posting to get the balance before it
    points.push({ t: new Date(h.createdAt).getTime(), v: running });
  }
  return points.sort((a, b) => a.t - b.t);
}
