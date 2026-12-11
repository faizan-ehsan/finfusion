'use client';

import { forwardRef, useCallback, useEffect, useId, useRef, useState, type ReactNode, type TextareaHTMLAttributes, type SelectHTMLAttributes } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, ArrowLeft, Check, CheckCircle2, ChevronDown, CircleDashed, Clock, Copy, Info, Lock, Search, TriangleAlert, X, XCircle } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import { useFmt } from '@/lib/use-fmt';
import { describeError, useM } from '@/lib/use-merchant';
import type { Permission } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { ErrorState, RowSkeleton } from '@/components/pay/shared';

/**
 * The portal's building blocks (P6.10): page frame, panels, KPIs, a data table,
 * badges, dialogs, form controls, code and copy. One file for the same reason
 * `components/pay/shared.tsx` is one file — each piece is small, and thirty-four
 * screens importing from twenty paths to build one table is worse.
 *
 * Every visible word here comes through `t()`, so a screen built from these
 * pieces is translated by construction; the portal's own vocabulary lives in
 * `lib/i18n/merchant-en.ts` and `merchant-ur.ts`.
 */

// --- Formatting ------------------------------------------------------------------------------

/**
 * Dates and numbers in the reader's language. Moved to `lib/use-fmt.ts` in
 * P6.11, when the customer's screens needed the same formatting; re-exported so
 * the portal's imports stay as they were.
 */
export { useFmt } from '@/lib/use-fmt';

export function DateText({ iso, time = false, relative = false, className }: { iso: string | null | undefined; time?: boolean; relative?: boolean; className?: string }) {
  const f = useFmt();
  if (!iso) return <span className={cn('text-muted', className)}>—</span>;
  return (
    <time dateTime={iso} title={f.dateTime(iso)} className={className}>
      <bdi>{relative ? f.relative(iso) : time ? f.dateTime(iso) : f.date(iso)}</bdi>
    </time>
  );
}

/** A money figure: always an LTR run, tabular, with its currency. */
export function Money({ value, asset, className, strong = false }: { value: string | null | undefined; asset: string; className?: string; strong?: boolean }) {
  if (value === null || value === undefined) return <span className="text-muted">—</span>;
  return (
    <bdi dir="ltr" className={cn('tabular-nums', strong ? 'font-semibold' : 'font-medium', className)}>
      {value} <span className="text-xs font-medium opacity-70">{asset}</span>
    </bdi>
  );
}

/** An id, a key, a number: monospace, LTR, never split by the bidi algorithm. */
export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <bdi dir="ltr" className={cn('font-mono text-[0.85em]', className)}>
      {children}
    </bdi>
  );
}

export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '—';
}

// --- Links that look like buttons ----------------------------------------------------------

/**
 * A navigation that looks like a button. A `<button>` inside an `<a>` is two
 * interactive elements nested — announced twice, focused twice — so a link to
 * another screen is a link, styled to match `Button`.
 */
export function LinkButton({ href, children, variant = 'primary', size = 'sm', className }: { href: string; children: ReactNode; variant?: 'primary' | 'outline' | 'ghost'; size?: 'sm' | 'md'; className?: string }) {
  const variants = {
    primary: 'bg-primary text-primary-fg shadow-e1 hover:brightness-110',
    outline: 'border border-border bg-transparent text-text hover:bg-surface-2',
    ghost: 'bg-transparent text-text hover:bg-surface-2',
  } as const;
  const sizes = { sm: 'h-9 px-3 text-sm', md: 'h-11 px-5 text-sm' } as const;
  return (
    <Link
      href={href}
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-md font-semibold transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2',
        variants[variant],
        sizes[size],
        className,
      )}
    >
      {children}
    </Link>
  );
}

// --- Page frame ------------------------------------------------------------------------------

export function NoAccess({ permission }: { permission: Permission }) {
  const t = useT();
  return (
    <div className="rounded-xl border border-dashed border-border px-6 py-14 text-center" data-testid="no-access">
      <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-surface-2">
        <Lock className="h-6 w-6 text-muted" aria-hidden />
      </div>
      <h2 className="mt-4 font-display text-lg font-semibold">{t('m.noAccess.title')}</h2>
      <p className="mx-auto mt-1.5 max-w-sm text-sm text-muted">{t('m.noAccess.body', { permission: t(`m.perm.${permission}` as MessageKey) })}</p>
    </div>
  );
}

/**
 * A portal page: its heading, what it is for, its actions — and, given a
 * permission, the "you cannot see this" state for a role without it, instead
 * of a page that loads and then fails every call.
 */
export function PortalPage({
  title,
  description,
  actions,
  back,
  perm,
  children,
  badge,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  back?: { href: string; label: string };
  perm?: Permission;
  badge?: ReactNode;
  children: ReactNode;
}) {
  const { can, merchant } = useM();
  const allowed = !perm || !merchant || can(perm);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      {back && (
        <Link href={back.href} className="inline-flex items-center gap-1.5 rounded-md text-sm font-medium text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
          {back.label}
        </Link>
      )}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-display text-2xl font-bold tracking-tight">{title}</h1>
            {badge}
          </div>
          {description && <p className="mt-1 max-w-2xl text-sm text-muted">{description}</p>}
        </div>
        {allowed && actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {allowed || !perm ? children : <NoAccess permission={perm} />}
    </div>
  );
}

export function Panel({
  title,
  description,
  actions,
  children,
  className,
  id,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  const auto = useId();
  const headingId = id ?? `panel-${auto}`;
  return (
    <section aria-labelledby={title ? headingId : undefined} className={cn('rounded-2xl border border-border bg-surface p-5 shadow-e1', className)}>
      {(title || actions) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {title && (
              <h2 id={headingId} className="font-display text-base font-semibold">
                {title}
              </h2>
            )}
            {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Kpi({ label, value, hint, icon: Icon, tone = 'default' }: { label: string; value: ReactNode; hint?: ReactNode; icon?: typeof Check; tone?: 'default' | 'success' | 'warning' | 'danger' }) {
  const tones = {
    default: 'bg-primary/10 text-primary',
    success: 'bg-success/12 text-success',
    warning: 'bg-warning/12 text-warning',
    danger: 'bg-danger/10 text-danger',
  } as const;
  return (
    <div className="rounded-2xl border border-border bg-surface p-4 shadow-e1">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted">{label}</p>
        {Icon && (
          <span className={cn('grid h-8 w-8 place-items-center rounded-lg', tones[tone])}>
            <Icon className="h-4 w-4" aria-hidden />
          </span>
        )}
      </div>
      <div className="mt-2 font-display text-2xl font-bold">{value}</div>
      {hint && <div className="mt-1 text-xs text-muted">{hint}</div>}
    </div>
  );
}

export function KpiGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">{children}</div>;
}

export function DefinitionList({ items, className }: { items: Array<{ label: string; value: ReactNode; hidden?: boolean }>; className?: string }) {
  return (
    <dl className={cn('grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2', className)}>
      {items
        .filter((i) => !i.hidden)
        .map((i) => (
          <div key={i.label} className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wider text-muted">{i.label}</dt>
            <dd className="mt-0.5 break-words text-sm">{i.value}</dd>
          </div>
        ))}
    </dl>
  );
}

// --- Notices and errors ------------------------------------------------------------------------

export function Notice({ tone = 'info', title, children, action, className }: { tone?: 'info' | 'warning' | 'danger' | 'success'; title?: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  const styles = {
    info: { box: 'border-info/30 bg-info/8', icon: Info, color: 'text-info' },
    warning: { box: 'border-warning/40 bg-warning/10', icon: AlertTriangle, color: 'text-warning' },
    danger: { box: 'border-danger/30 bg-danger/8', icon: TriangleAlert, color: 'text-danger' },
    success: { box: 'border-success/30 bg-success/8', icon: CheckCircle2, color: 'text-success' },
  }[tone];
  const Icon = styles.icon;
  return (
    <div role={tone === 'danger' ? 'alert' : 'note'} className={cn('flex items-start gap-3 rounded-xl border px-4 py-3 text-sm', styles.box, className)}>
      <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', styles.color)} aria-hidden />
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={cn(title && 'mt-0.5', 'text-muted')}>{children}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** A failed call, in the reader's language, with the server's own words where they help. */
export function ApiErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const t = useT();
  const d = describeError(error);
  const message = d.words ? `${t(d.key)} ${d.words}` : t(d.key);
  return <ErrorState message={message} onRetry={onRetry} />;
}

export function useErrorText() {
  const t = useT();
  return useCallback(
    (e: unknown) => {
      const d = describeError(e);
      return d.words ? `${t(d.key)} ${d.words}` : t(d.key);
    },
    [t],
  );
}

// --- Status --------------------------------------------------------------------------------------

const GOOD = new Set(['succeeded', 'completed', 'paid', 'active', 'approved', 'won', 'fulfilled', 'healthy', 'enabled', 'trialing', 'open_link', 'ok']);
const WAIT = new Set(['processing', 'pending', 'requires_action', 'open', 'evidence', 'review', 'in_review', 'partially_paid', 'partial', 'draft', 'incomplete', 'unfulfilled', 'new', 'degraded', 'in_flight', 'posting', 'more_info']);
const BAD = new Set(['failed', 'canceled', 'declined', 'lost', 'void', 'rejected', 'past_due', 'dead', 'failing', 'revoked', 'incomplete_expired', 'mismatch', 'suspended', 'uncollectible']);

/**
 * A status, translated, with a shape as well as a colour — so it reads for
 * someone who cannot tell the colours apart (see `StatusPill`).
 */
export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const t = useT();
  const key = `m.status.${status}` as MessageKey;
  const label = t(key);
  const tone = GOOD.has(status) ? 'good' : BAD.has(status) ? 'bad' : WAIT.has(status) ? 'wait' : 'neutral';
  const Icon = tone === 'good' ? Check : tone === 'bad' ? XCircle : tone === 'wait' ? Clock : CircleDashed;
  const styles = {
    good: 'text-success bg-success/10 border-success/25',
    wait: 'text-warning bg-warning/10 border-warning/25',
    bad: 'text-danger bg-danger/10 border-danger/25',
    neutral: 'text-muted bg-surface-2 border-border',
  }[tone];
  return (
    <span className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-semibold', styles, className)}>
      <Icon className="h-3 w-3" aria-hidden />
      {label === key ? status.replace(/_/g, ' ') : label}
    </span>
  );
}

export function ModeBadge({ mode }: { mode: 'test' | 'live' }) {
  const t = useT();
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold',
        mode === 'test' ? 'bg-warning/15 text-warning' : 'bg-success/12 text-success',
      )}
    >
      {mode === 'test' ? t('m.mode.test') : t('m.mode.live')}
    </span>
  );
}

// --- Table ---------------------------------------------------------------------------------------

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  align?: 'start' | 'end';
  /** Hidden below this breakpoint, to keep a phone's table to what matters. */
  hideBelow?: 'sm' | 'md' | 'lg';
  className?: string;
}

/**
 * A list as a real `<table>` — headers announced with each cell, a caption,
 * keyboard reachable — that scrolls sideways inside its own box on a phone
 * rather than widening the page. A row with an `href` is opened by the link in
 * its first cell (for the keyboard and screen readers) or a click anywhere on
 * it (for a mouse).
 */
export function DataTable<T>({
  caption,
  columns,
  rows,
  rowKey,
  href,
  loading,
  error,
  onRetry,
  empty,
}: {
  caption: string;
  columns: Array<Column<T>>;
  rows: T[] | undefined;
  rowKey: (row: T) => string;
  href?: (row: T) => string;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  empty?: ReactNode;
}) {
  const router = useRouter();
  const hide = { sm: 'hidden sm:table-cell', md: 'hidden md:table-cell', lg: 'hidden lg:table-cell' } as const;
  if (error) return <ApiErrorNotice error={error} onRetry={onRetry} />;
  if (loading && !rows) return <RowSkeleton rows={5} />;
  if (!rows || rows.length === 0) return <>{empty}</>;
  return (
    <div className="overflow-x-auto rounded-xl border border-border" role="region" aria-label={caption} tabIndex={0}>
      <table className="w-full min-w-[36rem] border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-surface-2/60">
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={cn('px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-muted', c.align === 'end' ? 'text-end' : 'text-start', c.hideBelow && hide[c.hideBelow])}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const to = href?.(row);
            return (
              <tr
                key={rowKey(row)}
                onClick={to ? (e) => {
                  if ((e.target as HTMLElement).closest('a,button,input,select,textarea')) return;
                  router.push(to);
                } : undefined}
                className={cn('border-t border-border', to && 'cursor-pointer transition-colors hover:bg-surface-2/60')}
              >
                {columns.map((c, i) => (
                  <td key={c.key} className={cn('px-4 py-3 align-middle', c.align === 'end' ? 'text-end' : 'text-start', c.hideBelow && hide[c.hideBelow], c.className)}>
                    {i === 0 && to ? (
                      <Link href={to} className="font-medium text-text underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                        {c.cell(row)}
                      </Link>
                    ) : (
                      c.cell(row)
                    )}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Cursor pagination as "load more": the API is keyset-paginated, newest first,
 * so there is no page 7 to jump to — only "the next twenty after these".
 *
 * **Live lists** (`live`) re-read the first page every `everyMs` while the tab
 * is visible and fold it in by key: new rows appear at the top, rows already
 * shown take their fresh state, and the older rows a person has loaded stay
 * where they are. The webhook delivery log uses it (M06 §3 "webhook log live"):
 * a delivery moving from retrying to delivered shows without a reload. A failed
 * refresh is left to the next tick — the list keeps what it had rather than
 * flashing an error for a blip — and a manual reload still reports one.
 */
export function usePaged<T>(
  load: (cursor: string | null) => Promise<{ data: T[]; meta: { nextCursor: string | null; hasMore: boolean } }>,
  deps: unknown[],
  options: { live?: { everyMs: number; key: (row: T) => string } } = {},
) {
  const [rows, setRows] = useState<T[] | undefined>(undefined);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const keyRef = useRef(options.live?.key);
  keyRef.current = options.live?.key;
  const everyMs = options.live?.everyMs;

  const fetchPage = useCallback(async (from: string | null, replace: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const page = await loadRef.current(from);
      const key = keyRef.current;
      setRows((prev) => {
        if (replace || !prev) return page.data;
        if (!key) return [...prev, ...page.data];
        // A live list may have moved under the cursor; never show a row twice.
        const have = new Set(prev.map(key));
        return [...prev, ...page.data.filter((r) => !have.has(key(r)))];
      });
      setCursor(page.meta.nextCursor);
      setHasMore(page.meta.hasMore);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setRows(undefined);
    void fetchPage(null, true);
    // The caller names what the list depends on (business, mode, filters).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    if (!everyMs) return;
    let stopped = false;
    const tick = async () => {
      const key = keyRef.current;
      if (!key || document.visibilityState !== 'visible') return;
      try {
        const page = await loadRef.current(null);
        if (stopped) return;
        setRows((prev) => {
          if (!prev) return prev;
          const fresh = new Set(page.data.map(key));
          return [...page.data, ...prev.filter((r) => !fresh.has(key(r)))];
        });
      } catch {
        /* the next tick tries again */
      }
    };
    const timer = setInterval(() => void tick(), everyMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // A change of filter restarts the timer with the new loader (`loadRef`).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [everyMs, ...deps]);

  return {
    rows,
    hasMore,
    loading,
    error,
    live: Boolean(everyMs),
    more: () => (cursor ? fetchPage(cursor, false) : Promise.resolve()),
    reload: () => fetchPage(null, true),
  };
}

export function LoadMore({ hasMore, loading, onMore, shown }: { hasMore: boolean; loading: boolean; onMore: () => void; shown: number }) {
  const t = useT();
  if (!hasMore && shown === 0) return null;
  return (
    <div className="flex items-center justify-between gap-3 pt-3 text-sm text-muted">
      <span aria-live="polite">{t('m.table.shown', { count: shown })}</span>
      {hasMore && (
        <Button variant="outline" size="sm" onClick={onMore} loading={loading}>
          {t('m.table.more')}
        </Button>
      )}
    </div>
  );
}

// --- Filters ---------------------------------------------------------------------------------------

export function FilterBar({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-end gap-3">{children}</div>;
}

/** A search box that waits for the person to stop typing before it asks the server. */
export function SearchInput({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => onChange(draft.trim()), 350);
    return () => clearTimeout(timer);
  }, [draft, value, onChange]);
  return (
    <div className="min-w-[12rem] flex-1">
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">
        {label}
      </label>
      <div className="flex h-10 items-center gap-2 rounded-lg border border-border bg-surface px-3 focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/12">
        <Search className="h-4 w-4 text-muted" aria-hidden />
        <input id={id} type="search" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={placeholder} className="h-full w-full bg-transparent text-sm outline-none placeholder:text-muted" />
      </div>
    </div>
  );
}

export function SelectFilter({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: Array<{ value: string; label: string }> }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">
        {label}
      </label>
      <div className="relative">
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="h-10 appearance-none rounded-lg border border-border bg-surface pe-9 ps-3 text-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/12">
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute end-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
      </div>
    </div>
  );
}

export function DateFilter({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted">
        {label}
      </label>
      <input id={id} type="date" dir="ltr" value={value} onChange={(e) => onChange(e.target.value)} className="h-10 rounded-lg border border-border bg-surface px-3 text-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/12" />
    </div>
  );
}

export function Tabs<T extends string>({ label, tabs, value, onChange }: { label: string; tabs: Array<{ id: T; label: string; count?: number }>; value: T; onChange: (v: T) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const { dir } = useDirection();
  function onKey(e: React.KeyboardEvent, i: number) {
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const backward = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    if (e.key !== forward && e.key !== backward) return;
    const next = e.key === forward ? (i + 1) % tabs.length : (i - 1 + tabs.length) % tabs.length;
    e.preventDefault();
    onChange(tabs[next].id);
    refs.current[next]?.focus();
  }
  return (
    <div role="tablist" aria-label={label} className="flex flex-wrap gap-1 rounded-xl border border-border bg-surface p-1">
      {tabs.map((tab, i) => (
        <button
          key={tab.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          role="tab"
          type="button"
          aria-selected={value === tab.id}
          tabIndex={value === tab.id ? 0 : -1}
          onKeyDown={(e) => onKey(e, i)}
          onClick={() => onChange(tab.id)}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
            value === tab.id ? 'bg-primary/10 text-primary' : 'text-muted hover:bg-surface-2 hover:text-text',
          )}
        >
          {tab.label}
          {tab.count !== undefined && <span className="rounded-full bg-surface-2 px-1.5 text-xs tabular-nums">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

// --- Dialog --------------------------------------------------------------------------------------

/**
 * A modal: labelled by its title, focus moved in and trapped, Escape and the
 * backdrop close it (unless it is busy), focus returned to whatever opened it.
 */
export function Modal({ open, title, description, onClose, children, footer, busy = false, wide = false }: { open: boolean; title: string; description?: ReactNode; onClose: () => void; children?: ReactNode; footer?: ReactNode; busy?: boolean; wide?: boolean }) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    const panel = panelRef.current;
    const first = panel?.querySelector<HTMLElement>('input,select,textarea,button:not([data-close])');
    (first ?? panel)?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose();
      if (e.key !== 'Tab' || !panelRef.current) return;
      const focusable = panelRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])');
      if (focusable.length === 0) return;
      const a = focusable[0];
      const z = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      (opener.current as HTMLElement | null)?.focus?.();
    };
  }, [open, busy, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-black/50 p-4 backdrop-blur-sm" onClick={() => !busy && onClose()}>
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            tabIndex={-1}
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ duration: 0.18 }}
            onClick={(e) => e.stopPropagation()}
            className={cn('my-8 w-full rounded-2xl border border-border bg-surface p-6 shadow-e2 outline-none', wide ? 'max-w-2xl' : 'max-w-md')}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 id={titleId} className="font-display text-lg font-bold">
                  {title}
                </h2>
                {description && <div className="mt-1 text-sm text-muted">{description}</div>}
              </div>
              <button type="button" data-close onClick={onClose} disabled={busy} aria-label={t('action.close')} className="rounded-md p-1.5 text-muted hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>
            {children && <div className="mt-4 space-y-4">{children}</div>}
            {footer && <div className="mt-6 flex flex-wrap justify-end gap-2">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// --- Form controls ---------------------------------------------------------------------------------

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; hint?: string; error?: string | null }>(
  ({ label, hint, error, className, id, ...props }, ref) => {
    const auto = useId();
    const fid = id ?? auto;
    return (
      <div className="space-y-1.5">
        <label htmlFor={fid} className="block text-sm font-medium">
          {label}
        </label>
        <textarea
          ref={ref}
          id={fid}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${fid}-err` : hint ? `${fid}-hint` : undefined}
          className={cn('min-h-[5rem] w-full rounded-lg border bg-surface px-3 py-2 text-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/12', error ? 'border-danger' : 'border-border', className)}
          {...props}
        />
        {error ? (
          <p id={`${fid}-err`} role="alert" className="text-xs text-danger">
            {error}
          </p>
        ) : hint ? (
          <p id={`${fid}-hint`} className="text-xs text-muted">
            {hint}
          </p>
        ) : null}
      </div>
    );
  },
);
TextArea.displayName = 'TextArea';

export const SelectField = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement> & { label: string; hint?: string; options: Array<{ value: string; label: string }> }>(
  ({ label, hint, options, className, id, ...props }, ref) => {
    const auto = useId();
    const fid = id ?? auto;
    return (
      <div className="space-y-1.5">
        <label htmlFor={fid} className="block text-sm font-medium">
          {label}
        </label>
        <div className="relative">
          <select ref={ref} id={fid} aria-describedby={hint ? `${fid}-hint` : undefined} className={cn('h-11 w-full appearance-none rounded-lg border border-border bg-surface pe-9 ps-3 text-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/12', className)} {...props}>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
        </div>
        {hint && (
          <p id={`${fid}-hint`} className="text-xs text-muted">
            {hint}
          </p>
        )}
      </div>
    );
  },
);
SelectField.displayName = 'SelectField';

/** An on/off setting: a real switch, announced as one, with its label and what it does. */
export function Switch({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; description?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium">
          {label}
        </label>
        {description && (
          <p id={`${id}-d`} className="mt-0.5 text-xs text-muted">
            {description}
          </p>
        )}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={description ? `${id}-d` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:opacity-50',
          checked ? 'bg-primary' : 'bg-border',
        )}
      >
        <span className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-5 rtl:-translate-x-5' : 'translate-x-0')} />
      </button>
    </div>
  );
}

export function CheckboxGroup<T extends string>({ legend, options, value, onChange, columns = 2 }: { legend: string; options: Array<{ value: T; label: string; hint?: string }>; value: T[]; onChange: (v: T[]) => void; columns?: 1 | 2 | 3 }) {
  const grid = { 1: 'grid-cols-1', 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-3' }[columns];
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      <div className={cn('grid gap-2', grid)}>
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <label key={o.value} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors', on ? 'border-primary bg-primary/5' : 'border-border hover:bg-surface-2')}>
              <input type="checkbox" className="mt-0.5 accent-[var(--color-primary)]" checked={on} onChange={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])} />
              <span className="min-w-0">
                <span className="block font-medium">{o.label}</span>
                {o.hint && <span className="block text-xs text-muted">{o.hint}</span>}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

// --- Code and copy -----------------------------------------------------------------------------------

export function CopyButton({ value, label, className }: { value: string; label: string; className?: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <button
        type="button"
        onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
        className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary', className)}
        aria-label={t('m.copy.aria', { what: label })}
      >
        {copied ? <Check className="h-4 w-4 text-success" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
        {copied ? t('action.copied') : t('action.copy')}
      </button>
      <span aria-live="polite" className="sr-only">
        {copied ? t('m.copy.done', { what: label }) : ''}
      </span>
    </>
  );
}

/** A value to copy — a key, a URL, a secret shown once. */
export function CopyValue({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  return (
    <div className={cn('rounded-lg border p-3', secret ? 'border-warning/40 bg-warning/8' : 'border-border bg-surface-2/40')}>
      <p className="text-xs font-medium uppercase tracking-wider text-muted">{label}</p>
      <div className="mt-1 flex items-center gap-2">
        <code dir="ltr" className="min-w-0 flex-1 break-all font-mono text-sm">
          {value}
        </code>
        <CopyButton value={value} label={label} />
      </div>
    </div>
  );
}

export function CodeBlock({ code, label }: { code: string; label: string }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-[#0b1020] text-slate-100">
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-1.5">
        <span className="text-xs font-medium text-slate-300">{label}</span>
        <CopyButton value={code} label={label} className="text-slate-300 hover:bg-white/10 hover:text-white" />
      </div>
      <pre dir="ltr" className="overflow-x-auto p-4 text-[0.8rem] leading-relaxed" tabIndex={0} aria-label={label}>
        <code>{code}</code>
      </pre>
    </div>
  );
}
