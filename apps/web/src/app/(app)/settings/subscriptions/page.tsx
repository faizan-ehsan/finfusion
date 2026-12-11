'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { AlertTriangle, ArrowRight, Repeat, Store } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { EmptyState, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { SubscriptionStatusPill } from '@/components/customer/parts';
import { Money } from '@/components/merchant/ui';
import { checkout, checkoutErrorText, everyText, subscriptionPath, type MySubscriptionRow } from '@/lib/checkout';
import { useT } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

const RUNNING = new Set<MySubscriptionRow['status']>(['trialing', 'active', 'past_due', 'incomplete']);

/**
 * Settings → Subscriptions (M06, P6.11).
 *
 * Every live subscription the person pays, at any business: what it costs, how
 * often, what happens next. Managing one — cancel, keep it after all, change
 * the card or wallet it is paid from — happens on its own hosted page
 * (`/subscribe/[token]`, P6.6), which already does all three under the right
 * checks; a second copy of those controls here would be a second place for
 * them to drift. This page is the index that page never had.
 */
export default function MySubscriptionsPage() {
  const t = useT();
  const [rows, setRows] = useState<MySubscriptionRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await checkout.mySubscriptions());
    } catch (e) {
      setError(checkoutErrorText(t, e));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const running = rows?.filter((r) => RUNNING.has(r.status)) ?? [];
  const ended = rows?.filter((r) => !RUNNING.has(r.status)) ?? [];

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('c.subs.title')} />
      <p className="-mt-4 mb-8 text-sm text-muted">{t('c.subs.intro')}</p>

      {error && <ErrorState message={error} onRetry={() => void load()} />}
      {!rows && !error && <RowSkeleton rows={3} />}
      {rows && rows.length === 0 && <EmptyState icon={Repeat} title={t('c.subs.empty')} body={t('c.subs.emptyBody')} />}

      {rows && rows.length > 0 && (
        <div className="space-y-8">
          {running.length > 0 && <Group title={t('c.subs.running')} rows={running} />}
          {ended.length > 0 && <Group title={t('c.subs.ended')} rows={ended} />}
        </div>
      )}

      <Link
        href="/settings/businesses"
        className="mt-10 flex items-center justify-between gap-3 rounded-xl border border-dashed border-border px-4 py-3 text-sm text-muted transition-colors hover:bg-surface-2 hover:text-text"
      >
        <span className="flex items-center gap-2">
          <Store className="h-4 w-4" aria-hidden />
          {t('c.subs.savedLink')}
        </span>
        <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
      </Link>
    </div>
  );
}

function Group({ title, rows }: { title: string; rows: MySubscriptionRow[] }) {
  return (
    <section>
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">{title}</h2>
      <ul className="space-y-2" data-testid="subscription-list">
        {rows.map((r, i) => (
          <Row key={r.id} r={r} index={i} />
        ))}
      </ul>
    </section>
  );
}

function Row({ r, index }: { r: MySubscriptionRow; index: number }) {
  const t = useT();
  const f = useFmt();
  const next = nextLine(r, t, f);
  return (
    <motion.li initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: Math.min(index, 10) * 0.03 }}>
      <Link
        href={subscriptionPath(r.url)}
        className="flex items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3 transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        aria-label={t('c.subs.manageAria', { plan: r.plan.name, name: r.merchant.name })}
      >
        <span className={cn('grid h-10 w-10 shrink-0 place-items-center rounded-lg', r.status === 'past_due' ? 'bg-danger/10 text-danger' : 'bg-surface-2 text-muted')}>
          {r.status === 'past_due' ? <AlertTriangle className="h-5 w-5" aria-hidden /> : <Repeat className="h-5 w-5" aria-hidden />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">
            <bdi>{r.plan.name}</bdi>
            <span className="font-normal text-muted"> · {r.merchant.name}</span>
          </p>
          <p className="text-xs text-muted">
            <Money value={r.amount} asset={r.asset} /> {everyText(t, r.plan.interval, r.plan.intervalCount)}
          </p>
          {next && <p className={cn('mt-0.5 text-xs', r.status === 'past_due' ? 'text-danger' : 'text-muted')}>{next}</p>}
        </div>
        <SubscriptionStatusPill status={r.status} />
        <ArrowRight className="h-4 w-4 shrink-0 text-muted rtl:rotate-180" aria-hidden />
      </Link>
    </motion.li>
  );
}

/** What happens next, in a line: the next charge, a retry, a trial or a period ending, or when it ended. */
function nextLine(r: MySubscriptionRow, t: ReturnType<typeof useT>, f: ReturnType<typeof useFmt>): string | null {
  if (r.status === 'canceled' || r.status === 'incomplete_expired') return r.endedAt ? t('c.subs.endedOn', { date: f.date(r.endedAt) }) : null;
  if (r.cancelAtPeriodEnd) {
    const at = r.status === 'trialing' ? r.trialEnd : r.currentPeriodEnd;
    return at ? t('c.subs.endsOn', { date: f.date(at) }) : null;
  }
  if (r.upcoming?.retry) return t('c.subs.retry', { amount: r.upcoming.amount, asset: r.asset, date: f.dateTime(r.upcoming.at) });
  if (r.status === 'past_due') return t('c.subs.overdue', { amount: r.dunning?.amountDue ?? r.amount, asset: r.asset });
  if (r.status === 'trialing' && r.trialEnd) {
    return r.upcoming ? t('c.subs.trialThen', { date: f.date(r.trialEnd), amount: r.upcoming.amount, asset: r.asset }) : t('c.subs.trialEnds', { date: f.date(r.trialEnd) });
  }
  if (r.upcoming) return t('c.subs.next', { amount: r.upcoming.amount, asset: r.asset, date: f.date(r.upcoming.at) });
  return null;
}
