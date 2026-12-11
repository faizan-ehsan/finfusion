'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, CheckCheck } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import { merchantApi, type Notification } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DateText, GPage, Tabs, useErrorText } from '@/components/growth/ui';
import { useAgent } from '@/components/growth/agent-shell';

/**
 * Agent #15 — the counter's alerts: approval, suspension, float received or
 * recalled, settlements. They are the owner's own inbox entries that carry
 * this agent's id; the customer-side alerts (your cash-in arrived) stay in
 * the personal inbox.
 */
export default function AgentNotificationsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const { agent } = useAgent();
  const q = useQuery({ queryKey: ['a-notifications'], queryFn: () => merchantApi.notifications() });
  const [view, setView] = useState<'all' | 'unread'>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = (q.data?.data ?? []).filter((n) => {
    const d = n.data ?? {};
    return (
      Boolean(agent) &&
      (d.agentId === agent?.id ||
        d.subAgentId === agent?.id ||
        (d.agentCode === agent?.agentCode && !d.customerUserId))
    );
  });
  const unread = mine.filter((n) => !n.read);
  const shown = view === 'unread' ? unread : mine;

  async function markRead(list: Notification[]) {
    setBusy(true);
    setError(null);
    try {
      for (const n of list) await merchantApi.markRead(n.id);
      await qc.invalidateQueries({ queryKey: ['a-notifications'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <GPage
      title={t('g.notif.title')}
      description={t('g.notif.intro')}
      wide={false}
      actions={
        unread.length > 0 ? (
          <Button variant="outline" size="sm" loading={busy} onClick={() => void markRead(unread)}>
            <CheckCheck className="h-4 w-4" aria-hidden /> {t('g.notif.markAll')}
          </Button>
        ) : undefined
      }
    >
      <Tabs
        label={t('g.notif.title')}
        tabs={[
          { id: 'all', label: t('g.all'), count: mine.length },
          { id: 'unread', label: t('g.notif.unread'), count: unread.length },
        ]}
        value={view}
        onChange={setView}
      />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {q.isLoading && <RowSkeleton rows={4} />}
      {q.data && shown.length === 0 && (
        <EmptyState icon={Bell} title={t('g.notif.none')} body={t('g.notif.noneHint')} />
      )}
      {shown.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
          {shown.map((n) => (
            <li
              key={n.id}
              className={cn('flex items-start gap-3 px-4 py-3', !n.read && 'bg-primary/5')}
            >
              <span
                className={cn(
                  'mt-1.5 h-2 w-2 shrink-0 rounded-full',
                  n.read ? 'bg-transparent' : 'bg-primary',
                )}
                aria-hidden
              />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">
                  <bdi>{n.title}</bdi>
                </p>
                <p className="text-sm text-muted">
                  <bdi>{n.body}</bdi>
                </p>
                <p className="mt-1 text-xs text-muted">
                  <DateText iso={n.createdAt} relative />
                </p>
              </div>
              {!n.read && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void markRead([n])}
                >
                  {t('g.notif.markRead')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </GPage>
  );
}
