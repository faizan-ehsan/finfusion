'use client';

/**
 * VirtualList (M02 §3 perf) — windowed rendering for long transaction lists.
 *
 * Deliberately dependency-free and deliberately *conditional*: below
 * `threshold` items it renders the plain list, because virtualization costs
 * absolute positioning, a fixed row height and a scroll container — all
 * complexity that buys nothing for the 20-row case that most users see. It only
 * engages once a list is long enough for the DOM cost to actually matter.
 *
 * Rows must be uniform height (`itemHeight`), which is true for the ledger and
 * activity lists this serves.
 */
import { useCallback, useRef, useState } from 'react';
import { cn } from '@/lib/cn';

export interface VirtualListProps<T> {
  items: T[];
  itemHeight: number;
  /** Visible viewport height in px. */
  height: number;
  renderItem: (item: T, index: number) => React.ReactNode;
  /** Rows rendered above and below the viewport to hide scroll tearing. */
  overscan?: number;
  /** Below this many items, skip virtualization entirely. */
  threshold?: number;
  className?: string;
  emptyState?: React.ReactNode;
}

export function VirtualList<T>({
  items,
  itemHeight,
  height,
  renderItem,
  overscan = 6,
  threshold = 40,
  className,
  emptyState,
}: VirtualListProps<T>) {
  const [scrollTop, setScrollTop] = useState(0);
  const frame = useRef<number | null>(null);

  // Coalesce scroll events to one state update per animation frame.
  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop;
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setScrollTop(next);
    });
  }, []);

  if (items.length === 0) return <>{emptyState ?? null}</>;

  if (items.length < threshold) {
    return <div className={className}>{items.map((item, i) => renderItem(item, i))}</div>;
  }

  const total = items.length * itemHeight;
  const first = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
  const visibleCount = Math.ceil(height / itemHeight) + overscan * 2;
  const last = Math.min(items.length, first + visibleCount);
  const slice = items.slice(first, last);

  return (
    <div
      className={cn('overflow-y-auto', className)}
      style={{ height }}
      onScroll={onScroll}
      // The window is a rendering detail; assistive tech should still see one list.
      role="list"
      aria-rowcount={items.length}
    >
      <div style={{ height: total, position: 'relative' }}>
        <div style={{ transform: `translateY(${first * itemHeight}px)` }}>
          {slice.map((item, i) => (
            <div key={first + i} style={{ height: itemHeight }} role="listitem">
              {renderItem(item, first + i)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
