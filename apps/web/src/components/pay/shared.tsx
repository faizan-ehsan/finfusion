'use client';

import { useEffect, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  Check,
  CircleDashed,
  Clock,
  Copy,
  Landmark,
  Link2,
  RefreshCw,
  TriangleAlert,
  FileText,
  Smartphone,
  Heart,
  Ticket,
  Globe2,
  ShoppingBag,
  Undo2,
  Store,
  CreditCard,
  Banknote,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import { en } from '@/lib/i18n/en';

/**
 * The small pieces every payment screen shares.
 *
 * Kept together rather than one file each: none is more than a few dozen lines,
 * and splitting them would mean fifteen screens importing from nine paths to
 * assemble one row.
 */

// --- Status -------------------------------------------------------------------

const STATUS_STYLE: Record<string, { tone: string; icon: typeof Check; label?: string }> = {
  settled: { tone: 'text-success bg-success/10 border-success/25', icon: Check },
  succeeded: { tone: 'text-success bg-success/10 border-success/25', icon: Check },
  completed: { tone: 'text-success bg-success/10 border-success/25', icon: Check },
  paid: { tone: 'text-success bg-success/10 border-success/25', icon: Check },
  active: { tone: 'text-success bg-success/10 border-success/25', icon: Check },
  pending: { tone: 'text-warning bg-warning/10 border-warning/25', icon: Clock },
  initiated: { tone: 'text-info bg-info/10 border-info/25', icon: CircleDashed },
  processing: { tone: 'text-info bg-info/10 border-info/25', icon: RefreshCw },
  paused: { tone: 'text-muted bg-surface-2 border-border', icon: Clock },
  partial: { tone: 'text-warning bg-warning/10 border-warning/25', icon: CircleDashed },
  failed: { tone: 'text-danger bg-danger/10 border-danger/25', icon: TriangleAlert },
  returned: { tone: 'text-danger bg-danger/10 border-danger/25', icon: TriangleAlert },
  declined: { tone: 'text-danger bg-danger/10 border-danger/25', icon: Ban },
  cancelled: { tone: 'text-muted bg-surface-2 border-border', icon: Ban },
  expired: { tone: 'text-muted bg-surface-2 border-border', icon: Ban },
};

/**
 * A status, with a shape as well as a colour.
 *
 * Colour alone fails for the ~8% of men with a colour-vision deficiency, and
 * "did my money arrive?" is exactly the question you cannot afford to answer
 * wrongly. The icon carries the meaning; the colour reinforces it.
 */
/**
 * A status word in the reader's language. The services send their own enum
 * values (`settled`, `processing`); the ones a person meets have `c.status.*`
 * keys, and an unknown one is shown as sent rather than hidden.
 */
export function useStatusLabel(): (status: string) => string {
  const t = useT();
  return (status: string) => {
    const key = `c.status.${status.toLowerCase()}`;
    return key in en ? t(key as MessageKey) : status;
  };
}

export function StatusPill({ status, className }: { status: string; className?: string }) {
  const label = useStatusLabel();
  const key = status.toLowerCase();
  const style = STATUS_STYLE[key] ?? { tone: 'text-muted bg-surface-2 border-border', icon: CircleDashed };
  const Icon = style.icon;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold capitalize',
        style.tone,
        className,
      )}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden />
      {label(status)}
    </span>
  );
}

// --- Money --------------------------------------------------------------------

/**
 * An amount, with the direction shown by sign and icon rather than colour alone.
 *
 * Tabular figures matter more here than they look: in a list of amounts, a
 * proportional font makes the decimal points wander, and a column of money that
 * does not line up is genuinely harder to scan for the one wrong number.
 */
export function Amount({
  value,
  asset,
  direction,
  size = 'md',
  className,
}: {
  value: string;
  asset: string;
  direction?: 'in' | 'out';
  size?: 'sm' | 'md' | 'lg' | 'hero';
  className?: string;
}) {
  const sizes = {
    sm: 'text-sm',
    md: 'text-base',
    lg: 'text-2xl',
    hero: 'text-4xl sm:text-5xl',
  } as const;
  const sign = direction === 'out' ? '−' : direction === 'in' ? '+' : '';
  return (
    // `<bdi dir="ltr">` — a money figure is an LTR run, and without isolation
    // the bidi algorithm reorders it inside an RTL page: "+22.50 USD" rendered
    // as "USD 22.50+", moving the sign to the far end of the number it belongs
    // to. On a transaction list that is the difference between money arriving
    // and money leaving, so it is a correctness bug and not a cosmetic one.
    <bdi
      dir="ltr"
      className={cn(
        'font-semibold tabular-nums',
        sizes[size],
        direction === 'in' && 'text-success',
        className,
      )}
    >
      {sign}
      {value} <span className="font-medium opacity-70">{asset}</span>
    </bdi>
  );
}

/**
 * Isolates a run of LTR text — a date, a count, an id — inside RTL copy.
 *
 * Same problem as `Amount`: "12 hr ago" comes out as "hr ago 12" and "8 items"
 * as "items 8", because the digits and the Latin words get reordered relative to
 * each other at the boundary. `<bdi>` tells the bidi algorithm to treat the
 * whole thing as one opaque run.
 */
export function Ltr({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <bdi dir="ltr" className={className}>
      {children}
    </bdi>
  );
}

export function DirectionIcon({ direction }: { direction: 'in' | 'out' }) {
  const Icon = direction === 'in' ? ArrowDownLeft : ArrowUpRight;
  return (
    <span
      className={cn(
        'grid h-10 w-10 shrink-0 place-items-center rounded-full',
        direction === 'in' ? 'bg-success/12 text-success' : 'bg-surface-2 text-text',
      )}
    >
      <Icon className="h-5 w-5" aria-hidden />
    </span>
  );
}

const KIND_ICONS: Record<string, typeof Check> = {
  transfer: Landmark,
  link_payment: Link2,
  bill: FileText,
  topup: Smartphone,
  donation: Heart,
  voucher: Ticket,
  remittance: Globe2,
  merchant_payment: ShoppingBag,
  merchant_refund: Undo2,
  merchant_withdrawal: Store,
  card: CreditCard,
  agent_cash: Banknote,
};

export function KindIcon({ kind }: { kind: string }) {
  const Icon = KIND_ICONS[kind] ?? ArrowUpRight;
  return <Icon className="h-4 w-4" aria-hidden />;
}

// --- Copy ---------------------------------------------------------------------

/**
 * A value with a copy button.
 *
 * Confirmation is inline and lasts ~1.6s rather than firing a toast: the user is
 * looking at the thing they just copied, so that is where the feedback belongs.
 */
export function CopyField({
  label,
  value,
  mono = true,
  className,
}: {
  label: string;
  value: string;
  mono?: boolean;
  className?: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <div className={cn('rounded-lg border border-border bg-surface p-3', className)}>
      <p className="text-xs font-medium uppercase tracking-wider text-muted">{label}</p>
      <div className="mt-1.5 flex items-center gap-2">
        <code className={cn('min-w-0 flex-1 truncate text-sm', mono ? 'font-mono' : 'font-sans')} dir="ltr">
          {value}
        </code>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => setCopied(true));
          }}
          className="shrink-0 rounded-md p-2 text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label={copied ? t('p.cf.copied', { label }) : t('p.cf.copy', { label })}
        >
          {copied ? <Check className="h-4 w-4 text-success" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
        </button>
      </div>
      {/* Announced politely so a screen-reader user learns the copy worked
          without the focus moving. */}
      <span aria-live="polite" className="sr-only">
        {copied ? t('p.cf.announced', { label }) : ''}
      </span>
    </div>
  );
}

// --- Timeline -------------------------------------------------------------------

export interface TimelineStep {
  status: string;
  at: string | null;
  reason?: string | null;
  /** False for a step that has not happened yet. */
  done: boolean;
  current?: boolean;
}

/**
 * A vertical progress timeline (M03 §2: "wire shows status timeline").
 *
 * Future steps are shown greyed rather than hidden: a wire that says only
 * "processing" leaves the user wondering what else can happen, and the honest
 * answer — "then it settles, or it comes back" — is reassuring.
 */
export function Timeline({ steps }: { steps: TimelineStep[] }) {
  const label = useStatusLabel();
  return (
    <ol className="relative space-y-0">
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        return (
          <li key={`${step.status}-${i}`} className="relative flex gap-4 pb-6 last:pb-0">
            {!last && (
              <span
                aria-hidden
                className={cn(
                  'absolute start-[15px] top-8 h-full w-0.5',
                  step.done ? 'bg-success/40' : 'bg-border',
                )}
              />
            )}
            <span
              className={cn(
                'relative z-10 grid h-8 w-8 shrink-0 place-items-center rounded-full border-2 transition-colors',
                step.done
                  ? 'border-success bg-success text-white'
                  : step.current
                    ? 'border-primary bg-bg text-primary'
                    : 'border-border bg-bg text-muted',
              )}
            >
              {step.done ? (
                <Check className="h-4 w-4" aria-hidden />
              ) : step.current ? (
                <RefreshCw className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <CircleDashed className="h-4 w-4" aria-hidden />
              )}
            </span>
            <div className="min-w-0 flex-1 pt-1">
              <p className={cn('font-medium capitalize', !step.done && !step.current && 'text-muted')}>
                {label(step.status)}
              </p>
              {step.at && (
                <time dateTime={step.at} className="text-sm text-muted">
                  {formatDateTime(step.at)}
                </time>
              )}
              {step.reason && <p className="mt-1 text-sm text-danger">{step.reason}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// --- States ---------------------------------------------------------------------

export function EmptyState({
  icon: Icon,
  title,
  body,
  action,
}: {
  icon: typeof Check;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="animate-fade-up rounded-xl border border-dashed border-border px-6 py-14 text-center">
      <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-surface-2">
        <Icon className="h-6 w-6 text-muted" aria-hidden />
      </div>
      <h3 className="mt-4 font-display text-lg font-semibold">{title}</h3>
      <p className="mx-auto mt-1.5 max-w-sm text-sm text-muted">{body}</p>
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}

/**
 * `data-testid` lets the browser suite ask "is this screen showing the user an
 * error?" without depending on ARIA roles.
 *
 * The first version of that check used `getByRole('alert')` and failed on all
 * thirteen screens — because Next.js mounts its own route announcer
 * (`#__next-route-announcer__`, `role="alert"`, empty) inside a shadow root,
 * and Playwright pierces shadow roots. The gate was measuring the framework
 * rather than the app. A testid the app owns cannot drift that way.
 */
export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const t = useT();
  return (
    <div role="alert" data-testid="error-state" className="rounded-lg border border-danger/30 bg-danger/8 p-4">
      <div className="flex items-start gap-3">
        <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-danger" aria-hidden />
        <div className="min-w-0 flex-1">
          {/* <bdi>: a message straight from a service is English; in the Urdu
              layout its full stop would otherwise move to the front. */}
          <p className="text-sm">
            <bdi>{message}</bdi>
          </p>
          {onRetry && (
            <button
              onClick={onRetry}
              className="mt-2 text-sm font-semibold text-primary underline-offset-4 hover:underline"
            >
              {t('action.retry')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function RowSkeleton({ rows = 4 }: { rows?: number }) {
  const t = useT();
  return (
    <div className="space-y-2" aria-busy aria-label={t('state.loading')}>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-lg p-3">
          <div className="h-10 w-10 shrink-0 animate-pulse rounded-full bg-surface-2" />
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-1/3 animate-pulse rounded bg-surface-2" />
            <div className="h-3 w-1/4 animate-pulse rounded bg-surface-2" />
          </div>
          <div className="h-4 w-20 animate-pulse rounded bg-surface-2" />
        </div>
      ))}
    </div>
  );
}

// --- Formatting -------------------------------------------------------------------

/**
 * The page's language as an Intl tag, read from `<html lang>` — which
 * `DirectionProvider` keeps in step with the toggle. These helpers are plain
 * functions called from everywhere (lists, receipts, timelines), so they read
 * the document rather than a hook; Urdu keeps Western digits, as every
 * statement here prints them (Phase 0–7 audit: they were English-only and
 * showed "12 min ago" inside Urdu pages).
 */
function intlTag(): string {
  const lang = typeof document === 'undefined' ? 'en' : document.documentElement.lang;
  return lang === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(intlTag(), {
    day: 'numeric',
    month: 'short',
    year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "just now", "12 min ago", "3 Aug" — relative only while it stays useful, in the page's language. */
export function formatRelative(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return iso;
  const rel = new Intl.RelativeTimeFormat(intlTag(), { numeric: 'auto' });
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return rel.format(0, 'minute');
  if (mins < 60) return rel.format(-mins, 'minute');
  const hours = Math.round(mins / 60);
  if (hours < 24) return rel.format(-hours, 'hour');
  const days = Math.round(hours / 24);
  // Past a week "37 days ago" is harder to place than a date.
  if (days < 7) return rel.format(-days, 'day');
  return formatDateTime(iso);
}

export function etaLabel(seconds: number): string {
  const unit = (value: number, u: 'second' | 'minute' | 'hour') =>
    `~${new Intl.NumberFormat(intlTag(), { style: 'unit', unit: u, unitDisplay: 'short' }).format(value)}`;
  if (seconds < 60) return unit(seconds, 'second');
  const mins = Math.round(seconds / 60);
  if (mins < 60) return unit(mins, 'minute');
  return unit(Math.round(mins / 60), 'hour');
}
