'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, CheckCheck, ChevronRight, Settings2 } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Notification } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DateText, LinkButton, Notice, PortalPage, Tabs, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #4 — the business's alerts: payments received, refunds, disputes,
 * invoices paid, settlements, webhooks that gave up, team changes. They are the
 * person's own inbox entries in the `business` category, for this business; the
 * same alerts also arrive live as toasts while the portal is open.
 *
 * Marking read goes alert by alert rather than through "read all", which would
 * also clear the person's personal notifications — not this page's to touch.
 */

/** Where an alert leads, from the ids it carries. */
function hrefFor(n: Notification): string | null {
  const d = n.data ?? {};
  const s = (k: string): string | null => {
    const v = d[k];
    return typeof v === 'string' ? v : null;
  };
  if (s('disputeId')) return `/m/disputes/${s('disputeId')}`;
  if (s('invoiceId')) return `/m/invoices/${s('invoiceId')}`;
  if (s('subscriptionId')) return `/m/subscriptions/${s('subscriptionId')}`;
  if (s('paymentId')) return `/m/payments/${s('paymentId')}`;
  if (s('withdrawalId') || s('settlementId')) return '/m/balance';
  if (s('endpointId')) return '/m/developers/webhooks';
  if (s('caseId') || n.title.toLowerCase().includes('verif')) return '/m/onboard';
  return null;
}

export default function MerchantNotificationsPage() {
  const t = useT();
  const errorText = useErrorText();
  const client = useQueryClient();
  const { id } = useM();
  const q = useQuery({ queryKey: ['m-notifications'], queryFn: () => merchantApi.notifications() });
  const [view, setView] = useState<'all' | 'unread'>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mine = (q.data?.data ?? []).filter((n) => {
    if (n.category !== 'business') return false;
    const owner = n.data?.merchantId;
    return typeof owner !== 'string' || owner === id;
  });
  const unread = mine.filter((n) => !n.read);
  const shown = view === 'unread' ? unread : mine;

  async function markRead(list: Notification[]) {
    setBusy(true);
    setError(null);
    try {
      for (const n of list) await merchantApi.markRead(n.id);
      await client.invalidateQueries({ queryKey: ['m-notifications'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PortalPage
      title={t('m.notif.title')}
      description={t('m.notif.subtitle')}
      actions={
        <>
          <LinkButton href="/m/settings/notifications" variant="outline">
            <Settings2 className="h-4 w-4" aria-hidden />
            {t('m.notif.settings')}
          </LinkButton>
          <Button size="sm" variant="outline" disabled={unread.length === 0} loading={busy} onClick={() => void markRead(unread)}>
            <CheckCheck className="h-4 w-4" aria-hidden />
            {t('m.notif.markAll')}
          </Button>
        </>
      }
    >
      <Tabs
        label={t('m.notif.filter')}
        value={view}
        onChange={setView}
        tabs={[
          { id: 'all', label: t('m.common.all'), count: mine.length },
          { id: 'unread', label: t('m.notif.unread'), count: unread.length },
        ]}
      />
      {error && <Notice tone="danger">{error}</Notice>}
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : q.isLoading ? (
        <RowSkeleton rows={5} />
      ) : shown.length === 0 ? (
        <EmptyState icon={Bell} title={view === 'unread' ? t('m.notif.noneUnread') : t('m.notif.none')} body={t('m.notif.noneBody')} />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface" aria-label={t('m.notif.title')}>
          {shown.map((n) => {
            const href = hrefFor(n);
            const body = (
              <div className="flex items-start gap-3 px-4 py-3.5">
                <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', n.read ? 'bg-transparent' : 'bg-primary')} aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className={cn('text-sm', n.read ? 'font-medium' : 'font-semibold')}>
                    <bdi>{n.title}</bdi>
                    {!n.read && <span className="sr-only"> — {t('m.notif.unread')}</span>}
                  </p>
                  <p className="mt-0.5 text-sm text-muted">
                    <bdi>{n.body}</bdi>
                  </p>
                  <p className="mt-1 text-xs text-muted">
                    <DateText iso={n.createdAt} relative />
                  </p>
                </div>
                {href && <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-muted rtl:rotate-180" aria-hidden />}
              </div>
            );
            return (
              <li key={n.id}>
                {href ? (
                  <Link
                    href={href}
                    onClick={() => {
                      if (!n.read) void merchantApi.markRead(n.id).then(() => client.invalidateQueries({ queryKey: ['m-notifications'] }));
                    }}
                    className="block transition-colors hover:bg-surface-2/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
                  >
                    {body}
                  </Link>
                ) : (
                  <div className="flex items-center">
                    <div className="flex-1">{body}</div>
                    {!n.read && (
                      <Button size="sm" variant="ghost" className="me-3" onClick={() => void markRead([n])}>
                        {t('m.notif.markRead')}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </PortalPage>
  );
}
