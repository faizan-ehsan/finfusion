'use client';

/**
 * Live ledger stream (M02 §3).
 *
 * Subscribes once per tab to `GET /api/v1/ledger/stream` (Server-Sent Events)
 * and invalidates the wallet queries whenever the money service reports a
 * `ledger.entry.posted` touching this user — so balances update the instant a
 * conversion or funding lands, with no polling and no manual refresh.
 *
 * SSE is read with `fetch` + ReadableStream rather than `EventSource` because
 * EventSource cannot send an Authorization header, and we will not put a JWT in
 * a query string (it would leak into access logs and browser history).
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getAccessToken, refreshSession } from './api';
import { useAuth } from '@/stores/auth';
import { qk } from './money';
import { pk } from './use-payments';

export interface LedgerEvent {
  topic: 'ledger.entry.posted';
  entryId: string;
  type: string;
  userIds: string[];
  assets: string[];
  at: string;
}

/** Splits an SSE byte stream into `{event, data}` frames. */
function* frames(buffer: string): Generator<{ event: string; data: string }, void, void> {
  for (const block of buffer.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    if (data.length > 0) yield { event, data: data.join('\n') };
  }
}

export function useLedgerStream(onEvent?: (e: LedgerEvent) => void): void {
  const qc = useQueryClient();
  const authenticated = useAuth((s) => s.authenticated);
  const handler = useRef(onEvent);
  handler.current = onEvent;

  // Re-runs on sign-in/sign-out, so a fresh login connects immediately rather
  // than waiting out the backoff from the signed-out attempts.
  useEffect(() => {
    if (!authenticated) return;
    let stopped = false;
    let attempt = 0;
    const controller = new AbortController();

    async function pump(): Promise<void> {
      const token = getAccessToken();
      if (!token) throw new Error('no-token');

      const res = await fetch('/api/v1/ledger/stream', {
        headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
        signal: controller.signal,
        cache: 'no-store',
      });
      if (res.status === 401) {
        const ok = await refreshSession();
        throw new Error(ok ? 'refreshed' : 'unauthorized');
      }
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);

      attempt = 0; // connected — reset backoff
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done || stopped) break;
        buf += value;
        // Keep the trailing partial frame in the buffer.
        const cut = buf.lastIndexOf('\n\n');
        if (cut === -1) continue;
        const complete = buf.slice(0, cut + 2);
        buf = buf.slice(cut + 2);

        for (const f of frames(complete)) {
          if (f.event !== 'ledger.entry.posted') continue;
          let parsed: LedgerEvent;
          try {
            parsed = JSON.parse(f.data) as LedgerEvent;
          } catch {
            continue;
          }
          void qc.invalidateQueries({ queryKey: qk.wallets });
          for (const asset of parsed.assets) {
            void qc.invalidateQueries({ queryKey: qk.walletHistory(asset) });
          }

          /**
           * The payment views, so M03 §3's "WebSocket for status transitions"
           * is actually satisfied: every Phase 3 movement ends in a ledger
           * entry, so this stream already carries them all.
           *
           * ## About the freeze this once caused
           *
           * An earlier attempt at exactly this froze the renderer, and the
           * comment left behind blamed `frames()` for re-processing its buffer.
           * That diagnosis was wrong — `buf = buf.slice(cut + 2)` above does
           * drop what it has yielded. It was a guess written to explain a
           * symptom, and it sat in the codebase looking like a finding.
           *
           * The actual cause was elsewhere entirely: the recipient picker was
           * typed against the wrong DTO and threw on every render of `/send`.
           * The invalidations widened the blast radius by making more screens
           * re-render, which is why reverting them appeared to fix it.
           */
          void qc.invalidateQueries({ queryKey: pk.activity });
          void qc.invalidateQueries({ queryKey: pk.transfers });
          void qc.invalidateQueries({ queryKey: pk.schedules });

          handler.current?.(parsed);
        }
      }
    }

    async function loop(): Promise<void> {
      while (!stopped) {
        try {
          await pump();
        } catch (e) {
          if (stopped || (e instanceof DOMException && e.name === 'AbortError')) return;
        }
        // Exponential backoff, capped — covers "not signed in yet" too.
        attempt = Math.min(attempt + 1, 6);
        const wait = Math.min(1000 * 2 ** (attempt - 1), 30_000);
        await new Promise((r) => setTimeout(r, wait));
      }
    }

    void loop();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [qc, authenticated]);
}

/** Mount once (in Providers) to keep exactly one stream open per tab. */
export function LedgerLive(): null {
  useLedgerStream();
  return null;
}
