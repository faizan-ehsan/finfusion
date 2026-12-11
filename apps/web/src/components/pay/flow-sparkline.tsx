'use client';

import { useMemo } from 'react';
import type { ActivityItem } from '@/lib/payments';
import { useDirection } from '@/lib/direction';
import { useT } from '@/lib/i18n';

/**
 * Monthly send/receive sparkline (M03 §2: "Charts: monthly send/receive
 * sparkline").
 *
 * ## Why two bars per month rather than a net line
 *
 * A net figure hides the thing people actually want to see. "£0 net" is the same
 * number whether nothing happened or £5,000 moved in each direction, and those
 * are entirely different months. Paired bars keep both quantities visible.
 *
 * ## Why it is drawn rather than charted
 *
 * Six months of two values does not need a charting library. This is ~40 lines
 * of SVG against a dependency that would be an order of magnitude larger than
 * the thing it draws.
 */
export function FlowSparkline({
  items,
  months = 6,
  className,
}: {
  items: ActivityItem[];
  months?: number;
  className?: string;
}) {
  const t = useT();
  const { locale } = useDirection();
  const tag = locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
  const buckets = useMemo(() => {
    const now = new Date();
    const out = Array.from({ length: months }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - (months - 1 - i), 1);
      return { label: d.toLocaleString(tag, { month: 'short' }), key: monthKey(d), in: 0, out: 0 };
    });
    const index = new Map(out.map((b, i) => [b.key, i]));

    for (const item of items) {
      const at = new Date(item.occurredAt);
      const slot = index.get(monthKey(at));
      if (slot === undefined) continue;
      const value = Number(item.total);
      if (!Number.isFinite(value)) continue;
      if (item.direction === 'in') out[slot].in += value;
      else out[slot].out += value;
    }
    return out;
  }, [items, months, tag]);

  const peak = Math.max(1, ...buckets.flatMap((b) => [b.in, b.out]));
  const hasData = buckets.some((b) => b.in > 0 || b.out > 0);
  if (!hasData) return null;

  return (
    <figure className={className}>
      <figcaption className="mb-3 flex items-center gap-4 text-xs">
        <span className="font-semibold uppercase tracking-wider text-muted">
          {t('p.fl.last', { count: months })}
        </span>
        <span className="flex items-center gap-1.5 text-muted">
          <span className="h-2 w-2 rounded-full bg-success" aria-hidden /> {t('p.fl.in')}
        </span>
        <span className="flex items-center gap-1.5 text-muted">
          <span className="h-2 w-2 rounded-full bg-primary" aria-hidden /> {t('p.fl.out')}
        </span>
      </figcaption>

      <div className="flex h-24 items-end gap-3">
        {buckets.map((b) => (
          <div key={b.key} className="flex flex-1 flex-col items-center gap-1.5">
            <div className="flex h-20 w-full items-end justify-center gap-1">
              <Bar value={b.in} peak={peak} tone="bg-success" label={t('p.fl.received', { month: b.label })} />
              <Bar value={b.out} peak={peak} tone="bg-primary" label={t('p.fl.sent', { month: b.label })} />
            </div>
            <span className="text-[11px] text-muted">{b.label}</span>
          </div>
        ))}
      </div>

      {/* The numbers themselves, for anyone who cannot read the bars. A chart
          that only exists visually is a chart half the audience cannot use. */}
      <table className="sr-only">
        <caption>{t('p.fl.caption')}</caption>
        <thead>
          <tr>
            <th>{t('p.fl.month')}</th>
            <th>{t('p.fl.receivedH')}</th>
            <th>{t('p.fl.sentH')}</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((b) => (
            <tr key={b.key}>
              <td>{b.label}</td>
              <td>{b.in.toFixed(2)}</td>
              <td>{b.out.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function Bar({
  value,
  peak,
  tone,
  label,
}: {
  value: number;
  peak: number;
  tone: string;
  label: string;
}) {
  // A floor of 2px so a small-but-real month is visible rather than invisible —
  // zero and "nearly zero" should not look the same.
  const height = value === 0 ? 0 : Math.max(2, Math.round((value / peak) * 76));
  return (
    <div
      className={`w-full max-w-[14px] rounded-t-sm ${tone} transition-[height] duration-500 ease-[cubic-bezier(0.16,1,0.3,1)]`}
      style={{ height: `${height}px` }}
      title={`${label}: ${value.toFixed(2)}`}
      aria-hidden
    />
  );
}

const monthKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;
