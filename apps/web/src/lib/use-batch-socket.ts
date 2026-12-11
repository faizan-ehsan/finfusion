'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import { getAccessToken } from './api';
import { mk } from './use-payments-ii';

/**
 * Live payout-batch status over the notification WebSocket (P04 §Outputs:
 * "batch status via WebSocket").
 *
 * ## It rides the gateway that already exists
 *
 * `services/notification` runs a socket.io gateway at `/ws/notifications`: a
 * client presents an access token in `handshake.auth.token`, joins a private
 * room `user:<sub>`, and receives events addressed to it. Payout events already
 * reach that service through the outbox relay, so batch progress needs a
 * subscriber — not a second live transport. Standing up a dedicated WebSocket on
 * the payments service would have put a third mechanism in one app (SSE for the
 * ledger, socket.io for notifications, and a new one here), each with its own
 * auth, reconnect and backoff to get wrong independently.
 *
 * ## What this gateway can actually tell us — and what it cannot
 *
 * The gateway emits exactly **one** event name, `'notification'`, with the
 * payload `{ id, title, body, category, templateKey, data }` (the last two since
 * P5.11). It does not emit `payout.batch.*`,
 * and the payload carries no batch id. Two consequences, both load-bearing:
 *
 * 1. **Filtering is by category, not by batch.** `payout.batch.completed` is
 *    category `money` and `payout.batch.awaiting_approval` is `security`. So
 *    this hook refetches the batch currently on screen when either arrives. A
 *    refetch triggered by an unrelated notification in the same category is a
 *    wasted request and nothing worse — whereas patching cached state from a
 *    payload that cannot identify its own batch would be a correctness bug.
 *
 * 2. **Only terminal and approval transitions are pushed.** There is no
 *    per-item progress notification, so the bar advancing from 400 to 700 rows
 *    comes from the polling floor in `usePayoutBatch`, not from here. This hook
 *    makes *completion* instant, which is the transition a user is actually
 *    waiting on. Recorded in `docs/known-gaps.md` rather than left implied.
 *
 * There is a third limit worth stating plainly: the emit is gated on the user's
 * in-app notification preference. Someone who has turned in-app notifications
 * off gets no socket events, and their batch screen falls back to polling
 * entirely. That is why the polling floor is not optional.
 *
 * ## The socket invalidates; it does not carry the truth
 *
 * An event says *something changed*, and the query refetches. The `GET` is
 * authoritative and cheap; the socket only decides *when* to ask. That makes a
 * dropped socket a latency problem rather than a correctness one.
 */

/** The categories the payout templates use. */
const RELEVANT_CATEGORIES = new Set(['money', 'security']);

interface NotificationPayload {
  id?: string;
  category?: string;
}

export interface BatchSocketState {
  /** True once the gateway has accepted the token and joined the room. */
  connected: boolean;
}

export function useBatchSocket(batchId: string | null): BatchSocketState {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!batchId) return;

    const token = getAccessToken();
    if (!token) return;

    /*
     * `path` is the gateway's mount point, not a namespace. socket.io defaults
     * to `/socket.io`, and pointing it at the wrong path fails as a silent
     * connect timeout rather than an error — worth naming explicitly.
     */
    // Straight to the gateway: `next start` does not proxy WebSocket upgrades
    // through its rewrites (see `next.config.mjs`). Same-origin only as a
    // fallback for a build without the variable.
    const options = {
      path: '/ws/notifications',
      auth: { token },
      transports: ['websocket'],
      // The polling floor in `usePayoutBatch` covers a socket that never
      // connects, so failing fast beats an indefinite retry storm against a
      // gateway that may simply be down.
      reconnectionAttempts: 5,
      reconnectionDelay: 1_000,
    };
    const gateway = process.env.NEXT_PUBLIC_GATEWAY_URL;
    const socket = gateway ? io(gateway, options) : io(options);

    const onNotification = (payload: NotificationPayload) => {
      if (payload?.category && !RELEVANT_CATEGORIES.has(payload.category)) return;
      void qc.invalidateQueries({ queryKey: mk.batch(batchId) });
      void qc.invalidateQueries({ queryKey: mk.batchItems(batchId) });
      void qc.invalidateQueries({ queryKey: mk.batches });
    };

    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', () => setConnected(false));
    socket.on('notification', onNotification);

    return () => {
      socket.off('notification', onNotification);
      socket.disconnect();
      setConnected(false);
    };
  }, [batchId, qc]);

  return { connected };
}
