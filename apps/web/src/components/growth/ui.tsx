'use client';

import { useCallback, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft, Check, CircleDashed, Clock, Copy, XCircle } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import { ApiError } from '@/lib/api';
import { StepUpDialog } from '@/components/step-up-dialog';
import { PageHeader } from '@/components/app/page-header';

/*
 * The growth pages' building blocks (P7.6): the agent portal (`/a`), rewards,
 * missions, referrals, promo, statements, nano-loans, and their admin pages.
 *
 * The merchant portal's kit is reused for what is not merchant-specific —
 * panels, KPIs, tables, modals, money and dates — re-exported here so a page
 * imports from one place; what is merchant-specific (its page frame needs the
 * business context) has a growth counterpart below.
 */
export {
  ApiErrorNotice,
  CopyButton,
  DataTable,
  DateText,
  DefinitionList,
  Kpi,
  KpiGrid,
  LoadMore,
  Modal,
  Money,
  Mono,
  Notice,
  Panel,
  SelectField,
  Tabs,
  TextArea,
  usePaged,
  useErrorText,
  type Column,
} from '@/components/merchant/ui';
export { BarChart } from '@/components/merchant/charts';

/** A page: heading, what it is for, its actions, and an optional way back. */
export function GPage({
  title,
  description,
  actions,
  back,
  badge,
  children,
  wide = true,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  back?: { href: string; label: string };
  badge?: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className={cn('mx-auto w-full space-y-6', wide ? 'max-w-6xl' : 'max-w-3xl')}>
      {back && (
        <Link
          href={back.href}
          className="inline-flex items-center gap-1.5 rounded-md text-sm font-medium text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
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
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

const GOOD = new Set([
  'approved',
  'posted',
  'active',
  'paid',
  'repaid',
  'recovered',
  'rewarded',
  'ready',
  'claimed',
]);
const WAIT = new Set([
  'pending',
  'awaiting_otp',
  'draft',
  'invited',
  'pending_approval',
  'due',
  'paused',
]);
const BAD = new Set([
  'failed',
  'rejected',
  'suspended',
  'expired',
  'canceled',
  'overdue',
  'defaulted',
  'written_off',
  'ended',
  'disabled',
]);

/** A status in the reader's language, with a shape as well as a colour. */
export function GStatus({ status, className }: { status: string; className?: string }) {
  const t = useT();
  const key = `g.status.${status}` as MessageKey;
  const label = t(key);
  const tone = GOOD.has(status)
    ? 'good'
    : BAD.has(status)
      ? 'bad'
      : WAIT.has(status)
        ? 'wait'
        : 'neutral';
  const Icon =
    tone === 'good' ? Check : tone === 'bad' ? XCircle : tone === 'wait' ? Clock : CircleDashed;
  const styles = {
    good: 'text-success bg-success/10 border-success/25',
    wait: 'text-warning bg-warning/10 border-warning/25',
    bad: 'text-danger bg-danger/10 border-danger/25',
    neutral: 'text-muted bg-surface-2 border-border',
  }[tone];
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-semibold',
        styles,
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden />
      {label === key ? status.replace(/_/g, ' ') : label}
    </span>
  );
}

/**
 * Runs a money action and, when the server asks for a step-up, shows the
 * dialog and runs it again once the person has confirmed it is them. The
 * dialog swaps in the elevated token, so the retry needs nothing extra.
 */
export function useGuardedAction(reason: string) {
  const [pending, setPending] = useState<(() => Promise<void>) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'step_up_required') setPending(() => fn);
      else setError(e);
    } finally {
      setBusy(false);
    }
  }, []);

  const dialog = pending ? (
    <StepUpDialog
      reason={reason}
      onCancel={() => setPending(null)}
      onVerified={() => {
        const again = pending;
        setPending(null);
        void run(again);
      }}
    />
  ) : null;

  return { run, busy, error, setError, dialog };
}

/** A labelled stat in a small card — for a page's headline numbers. */
export function Stat({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: 'default' | 'good' | 'warn' | 'bad';
}) {
  return (
    <div
      className={cn(
        'rounded-xl border p-4',
        tone === 'good'
          ? 'border-success/30 bg-success/5'
          : tone === 'warn'
            ? 'border-warning/30 bg-warning/5'
            : tone === 'bad'
              ? 'border-danger/30 bg-danger/5'
              : 'border-border bg-surface',
      )}
    >
      <p className="text-xs font-medium uppercase tracking-wider text-muted">{label}</p>
      <p className="mt-1 font-display text-xl font-bold tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-muted">{hint}</p>}
    </div>
  );
}

/** A progress bar with its numbers said aloud. */
export function Progress({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
        className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
      >
        <div
          className={cn(
            'h-full rounded-full transition-all',
            pct >= 100 ? 'bg-success' : 'bg-primary',
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/** Money as typed: digits and at most two decimals. */
export function isAmount(v: string): boolean {
  return /^\d{1,13}(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0;
}

/**
 * A page of the personal app (rewards, referrals, loans, statements): the
 * same frame as every other signed-in page — a back arrow, the title, the
 * language and theme toggles — then what the page is for.
 */
export function UPage({
  title,
  back = '/home',
  description,
  children,
  wide = false,
}: {
  title: string;
  back?: string;
  description?: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className={cn('mx-auto px-4 py-8', wide ? 'max-w-5xl' : 'max-w-3xl')}>
      <PageHeader title={title} back={back} />
      {description && <p className="-mt-5 mb-6 text-sm text-muted">{description}</p>}
      <div className="space-y-6">{children}</div>
    </div>
  );
}

/** A copy button that says what it copies — for a card with more than one thing to copy. */
export function CopyLabeled({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() =>
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        })
      }
      className={cn(
        'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
        className,
      )}
    >
      {copied ? (
        <Check className="h-4 w-4" aria-hidden />
      ) : (
        <Copy className="h-4 w-4" aria-hidden />
      )}
      <span aria-live="polite">{copied ? t('action.copied') : label}</span>
    </button>
  );
}
