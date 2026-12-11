'use client';

import { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Bell, BellOff, Check } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { NOTIFICATION_EVENT, hrefFor } from '@/components/app/live-notifications';
import Link from 'next/link';
import { useT, type MessageKey } from '@/lib/i18n';
import { en } from '@/lib/i18n/en';

interface Notification {
  id: string;
  category: string;
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
  /** The event's variables, stored with the row. Used to deep-link (P5.11). */
  data?: Record<string, unknown> | null;
}

export default function NotificationsPage() {
  const t = useT();
  /** A category's name in the page's language; one the settings page does not name stays as sent. */
  const catLabel = (c: string) => {
    const key = `s.notif.cat.${c}`;
    return key in en ? t(key as MessageKey) : c;
  };
  const { ready } = useRequireAuth();
  const [items, setItems] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  /** Screens doc #110: "filter by category". Null is every category. */
  const [category, setCategory] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api.get<{ data: Notification[] }>('/notifications');
    setItems(r.data);
    setLoading(false);
  }, []);
  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  // Live (P5.11): the app-wide socket announces each new notification, and the
  // inbox refetches rather than trusting the event — the list stays the truth.
  useEffect(() => {
    if (!ready) return;
    const onLive = () => void load();
    window.addEventListener(NOTIFICATION_EVENT, onLive);
    return () => window.removeEventListener(NOTIFICATION_EVENT, onLive);
  }, [ready, load]);

  async function markAll() {
    await api.post('/notifications/read-all');
    setItems((prev) => prev.map((n) => ({ ...n, read: true })));
  }
  async function markRead(id: string) {
    await api.patch(`/notifications/${id}/read`);
    setItems((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
  }

  if (!ready) return <PageLoading />;
  const unread = items.filter((n) => !n.read).length;
  const categories = Array.from(new Set(items.map((n) => n.category))).sort();
  const shown = category ? items.filter((n) => n.category === category) : items;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('p.nt.title')} />
      <div className="mb-4 flex items-center justify-between">
        <p className="text-sm text-muted">{unread > 0 ? t('p.nt.unread', { count: unread }) : t('p.nt.caughtUp')}</p>
        {unread > 0 && (
          <Button variant="ghost" size="sm" onClick={markAll}>
            <Check className="h-4 w-4" aria-hidden /> {t('p.nt.markAll')}
          </Button>
        )}
      </div>

      {categories.length > 1 && (
        <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label={t('p.nt.filter')}>
          {[null, ...categories].map((c) => (
            <button
              key={c ?? 'all'}
              type="button"
              aria-pressed={category === c}
              onClick={() => setCategory(c)}
              className={`rounded-full border px-3 py-1 text-xs font-medium capitalize transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                category === c ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted hover:bg-surface-2'
              }`}
            >
              {c ? catLabel(c) : t('p.nt.all')}
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-20 rounded-lg" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="grid place-items-center rounded-lg border border-dashed border-border py-16 text-center">
          <BellOff className="mb-3 h-8 w-8 text-muted" aria-hidden />
          <p className="text-sm text-muted">{t('p.nt.none')}</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {shown.map((n, i) => (
            <motion.li
              key={n.id}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: i * 0.03 }}
              onClick={() => !n.read && markRead(n.id)}
              className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 transition-colors ${
                n.read ? 'border-border bg-surface' : 'border-primary/30 bg-primary/5'
              }`}
            >
              <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-primary">
                <Bell className="h-4 w-4" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="truncate text-sm font-medium text-text">{n.title}</p>
                  {!n.read && <span className="h-2 w-2 shrink-0 rounded-full bg-primary" />}
                </div>
                <p className="mt-0.5 text-sm text-muted">{n.body}</p>
                {hrefFor(n) && (
                  <Link
                    href={hrefFor(n)!}
                    onClick={(e) => e.stopPropagation()}
                    className="mt-1 inline-block text-xs font-semibold text-primary underline-offset-4 hover:underline"
                  >
                    {n.data && 'challengeId' in n.data ? t('p.nt.review') : t('p.nt.open')}
                  </Link>
                )}
              </div>
            </motion.li>
          ))}
        </ul>
      )}
    </div>
  );
}
