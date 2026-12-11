'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AnimatePresence, motion } from 'framer-motion';
import { useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import { Bell, ShieldAlert, X } from 'lucide-react';
import { getAccessToken } from '@/lib/api';
import { ck } from '@/lib/use-cards';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { hrefFor } from '@/lib/notification-links';

/**
 * Live notifications for every signed-in page (P5.11).
 *
 * P05 asks for "push per event" and M05 §3 for "push/WebSocket for card
 * events". The service side had it — every card event reaches the notification
 * service, which emits on `/ws/notifications` — but only the payout batch
 * screen was listening. A purchase made on the phone never showed on an open
 * web card screen until the ten-second poll, and a 3-D Secure challenge raised
 * anywhere else could not be answered here at all.
 *
 * ## What it does with an event
 *
 * 1. Tells the rest of the app something changed: card events invalidate the
 *    card queries (the socket only decides *when* to refetch — the GET stays
 *    the truth, as `use-batch-socket.ts` explains), and every event nudges an
 *    open inbox via a window event.
 * 2. Shows it, briefly. A challenge gets a button to the challenge screen,
 *    built from the event's own data — it carries the challenge and the
 *    purchase, and never the code.
 *
 * One connection for the app, mounted by the signed-in layout, so there is one
 * socket to reason about rather than one per screen.
 */

interface LiveEvent {
  id: string;
  title: string;
  body: string;
  category: string;
  templateKey?: string;
  data?: Record<string, unknown>;
}

/** Dispatched on `window` so the inbox page can refresh without its own socket. */
export const NOTIFICATION_EVENT = 'finfusion:notification';

const SHOW_MS = 8_000;

export function LiveNotifications() {
  const t = useT();
  const qc = useQueryClient();
  const [toasts, setToasts] = useState<LiveEvent[]>([]);

  useEffect(() => {
    const token = getAccessToken();
    if (!token) return;

    // Straight to the gateway: `next start` does not proxy WebSocket upgrades
    // through its rewrites (see `next.config.mjs`). Same-origin only as a
    // fallback for a build without the variable.
    const options = {
      path: '/ws/notifications',
      auth: { token },
      transports: ['websocket'],
      reconnectionAttempts: 10,
      reconnectionDelay: 2_000,
    };
    const gateway = process.env.NEXT_PUBLIC_GATEWAY_URL;
    const socket = gateway ? io(gateway, options) : io(options);

    const onNotification = (event: LiveEvent) => {
      const key = event.templateKey ?? '';
      if (key.startsWith('card.')) {
        void qc.invalidateQueries({ queryKey: ck.all });
      }
      window.dispatchEvent(new CustomEvent(NOTIFICATION_EVENT, { detail: event }));

      setToasts((all) => [event, ...all.filter((x) => x.id !== event.id)].slice(0, 3));
      setTimeout(() => setToasts((all) => all.filter((x) => x.id !== event.id)), SHOW_MS);
    };

    socket.on('notification', onNotification);
    return () => {
      socket.off('notification', onNotification);
      socket.disconnect();
    };
  }, [qc]);

  return (
    <div
      aria-live="polite"
      aria-label={t('notify.live')}
      className="pointer-events-none fixed inset-x-0 top-10 z-50 flex flex-col items-center gap-2 px-4 sm:items-end sm:pe-6"
    >
      <AnimatePresence initial={false}>
        {toasts.map((n) => {
          const href = hrefFor(n);
          const challenge = n.templateKey === 'card.3ds_challenge';
          const Icon = challenge ? ShieldAlert : Bell;
          return (
            <motion.div
              key={n.id}
              layout
              initial={{ opacity: 0, y: -12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8 }}
              role={challenge ? 'alert' : 'status'}
              className={cn(
                'pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl border bg-surface p-3 shadow-e2',
                challenge ? 'border-warning/50' : 'border-border',
              )}
            >
              <Icon className={cn('mt-0.5 h-5 w-5 shrink-0', challenge ? 'text-warning' : 'text-primary')} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-text">{n.title}</p>
                <p className="mt-0.5 text-xs text-muted">{n.body}</p>
                {href && (
                  <Link
                    href={href}
                    onClick={() => setToasts((all) => all.filter((x) => x.id !== n.id))}
                    className="mt-2 inline-block text-xs font-semibold text-primary underline-offset-4 hover:underline"
                  >
                    {challenge ? t('notify.review') : t('notify.open')}
                  </Link>
                )}
              </div>
              <button
                type="button"
                aria-label={t('notify.dismiss')}
                onClick={() => setToasts((all) => all.filter((x) => x.id !== n.id))}
                className="rounded p-1 text-muted hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

/** Where a notification leads — in `lib/notification-links.ts` (P6.11), re-exported for the inbox. */
export { hrefFor };
