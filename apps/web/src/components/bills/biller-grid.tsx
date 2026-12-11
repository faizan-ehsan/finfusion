'use client';

import { useDeferredValue, useMemo, useState } from 'react';
import {
  Droplet,
  Flame,
  GraduationCap,
  Landmark,
  Search,
  ShieldCheck,
  Smartphone,
  Tv,
  Wifi,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import type { Biller, BillerCategory } from '@/lib/payments-ii';

/**
 * BillerGrid — pick who you are paying (screen 35).
 *
 * ## Search is the primary path, the grid is the fallback
 *
 * Somebody paying their electricity bill knows the word "electricity" before
 * they can find the lightning icon. So the search field is focused-reachable
 * first in the DOM, matches on name *and* category, and the category filter is
 * a refinement rather than a gate. Icon grids that force a category choice
 * first are optimised for the designer's mental model, not the payer's.
 *
 * ## Filtering happens on `useDeferredValue`
 *
 * The list is small enough to filter synchronously today, but this screen grows
 * to every biller in Pakistan. Deferring keeps the input responsive when the
 * list is long — typing never waits on a re-render of two hundred tiles.
 *
 * ## Empty is not the same as no-match
 *
 * "No billers yet" and "nothing matches *gas*" are different problems with
 * different fixes, and a single empty state that says neither leaves the user
 * guessing which one they have.
 */
export interface BillerGridProps {
  billers: Biller[];
  onSelect: (biller: Biller) => void;
  className?: string;
  /** Rendered above the grid — used for "recently paid". */
  children?: React.ReactNode;
}

/**
 * The nine categories M04 §Outputs names — no more, no fewer. Typed as a
 * `Record<BillerCategory, …>` so adding a tenth to the service without giving it
 * a label here fails the build rather than rendering a blank tile.
 */
export const CATEGORY_KEY: Record<BillerCategory, MessageKey> = {
  electricity: 'p.cat.electricity',
  gas: 'p.cat.gas',
  water: 'p.cat.water',
  telecom: 'p.cat.telecom',
  internet: 'p.cat.internet',
  tv: 'p.cat.tv',
  education: 'p.cat.education',
  government: 'p.cat.government',
  insurance: 'p.cat.insurance',
};

/**
 * One glyph per category, from the same icon set the rest of the app uses.
 *
 * `Record<BillerCategory, LucideIcon>` for the same reason as the labels: a new
 * category on the service should fail the build here rather than render a tile
 * with a hole in it.
 */
const CATEGORY_ICON: Record<BillerCategory, LucideIcon> = {
  electricity: Zap,
  gas: Flame,
  water: Droplet,
  telecom: Smartphone,
  internet: Wifi,
  tv: Tv,
  education: GraduationCap,
  government: Landmark,
  insurance: ShieldCheck,
};

export function BillerGrid({ billers, onSelect, className, children }: BillerGridProps) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<BillerCategory | 'all'>('all');
  const deferred = useDeferredValue(query);

  const categories = useMemo(() => {
    const present = new Set(billers.map((b) => b.category));
    return (Object.keys(CATEGORY_KEY) as BillerCategory[]).filter((c) => present.has(c));
  }, [billers]);

  const filtered = useMemo(() => {
    const q = deferred.trim().toLowerCase();
    return billers.filter((b) => {
      if (category !== 'all' && b.category !== category) return false;
      if (q === '') return true;
      return (
        b.name.toLowerCase().includes(q) || t(CATEGORY_KEY[b.category]).toLowerCase().includes(q)
      );
    });
  }, [billers, deferred, category, t]);

  const searching = query.trim() !== '' || category !== 'all';

  return (
    <div className={cn('flex flex-col gap-5', className)}>
      <div className="flex flex-col gap-3">
        <label className="relative block">
          <span className="sr-only">{t('bills.search')}</span>
          {/*
            `start-3` not `left-3` — in Urdu the field flips and the icon has to
            travel with it.
          */}
          <Search
            aria-hidden
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('bills.search')}
            autoComplete="off"
            className="w-full rounded-lg border border-border bg-surface py-2.5 pe-3 ps-10 text-sm text-text placeholder:text-muted focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </label>

        {categories.length > 1 && (
          <div
            role="group"
            aria-label={t('bills.filterCategory')}
            className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1"
          >
            <FilterChip active={category === 'all'} onClick={() => setCategory('all')}>
              {t('bills.all')}
            </FilterChip>
            {categories.map((c) => (
              <FilterChip key={c} active={category === c} onClick={() => setCategory(c)}>
                {t(CATEGORY_KEY[c])}
              </FilterChip>
            ))}
          </div>
        )}
      </div>

      {children}

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border p-10 text-center">
          <p className="text-sm font-medium text-text">
            {searching ? t('bills.noMatch') : t('bills.noBillers')}
          </p>
          <p className="mt-1 text-sm text-muted">
            {searching ? t('bills.noMatchBody') : t('bills.noBillersBody')}
          </p>
          {searching && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                setCategory('all');
              }}
              className="mt-4 rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-text transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              {t('bills.clearFilters')}
            </button>
          )}
        </div>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {filtered.map((b, i) => (
            <li key={b.id}>
              <button
                type="button"
                onClick={() => onSelect(b)}
                data-testid={b.triggers ? `biller-${b.id}` : undefined}
                className={cn(
                  'flex h-full w-full flex-col items-start gap-3 rounded-xl border border-border bg-surface p-4 text-start',
                  'shadow-e1 transition-[transform,box-shadow,border-color] duration-200 animate-fade-up',
                  'hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-e2',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                )}
                style={{ animationDelay: `${Math.min(i, 10) * 30}ms` }}
              >
                <span className="rounded-lg bg-primary/10 p-2 text-primary">
                  {(() => {
                    const Icon = CATEGORY_ICON[b.category];
                    return <Icon className="size-6" aria-hidden />;
                  })()}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-text">{b.name}</span>
                  <span className="block text-xs text-muted">{t(CATEGORY_KEY[b.category])}</span>
                </span>
                {b.chargesSurcharge && (
                  <span className="mt-auto rounded-full bg-warning/10 px-2 py-0.5 text-[10px] font-medium text-warning">
                    {t('bills.surcharge')}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
        active
          ? 'border-primary bg-primary text-primary-fg'
          : 'border-border bg-surface text-muted hover:bg-surface-2 hover:text-text',
      )}
    >
      {children}
    </button>
  );
}
