'use client';

/** Shared money types + hooks for the Money Core screens. */
import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

export interface Wallet {
  asset: string;
  symbol: string;
  name: string;
  type: 'fiat' | 'crypto';
  scale: number;
  status: 'open' | 'closed';
  isPrimary: boolean;
  available: string;
  held: string;
  pending: string;
}

export interface FxQuote {
  id: string;
  fromAsset: string;
  toAsset: string;
  rate: string;
  spreadBps: number;
  fromAmount: string;
  grossToAmount: string;
  fee: string;
  netToAmount: string;
  expiresAt: string;
  ttlSeconds: number;
}

export interface HistoryRow {
  id: string;
  direction: 'DR' | 'CR';
  amountMinor: string;
  sub: string;
  type: string;
  createdAt: string;
}

/** Query keys — the ledger SSE stream invalidates these when money moves. */
export const qk = {
  wallets: ['wallets'] as const,
  walletHistory: (asset: string) => ['wallets', asset, 'history'] as const,
};

/**
 * Why a wallet can't be closed yet, or null if it can.
 * Mirrors the server rule (zero balance) plus the primary-currency rule, so the
 * UI can explain the block before the user clicks. The server still re-checks.
 */
/**
 * Why a wallet cannot be closed, as a dictionary key — or null when it can.
 * A key rather than a sentence so the tooltip speaks the reader's language
 * (Phase 0–7 audit).
 */
export function walletCloseBlocker(w: Wallet): 'm.w.blockBalance' | 'm.w.blockPrimary' | null {
  const total = Number(w.available) + Number(w.held) + Number(w.pending);
  if (total > 0) return 'm.w.blockBalance';
  if (w.isPrimary) return 'm.w.blockPrimary';
  return null;
}

/**
 * Memoized `Intl.NumberFormat` instances (M02 §3 perf).
 *
 * Constructing a formatter is one of the more expensive things in the DOM-free
 * part of a render — it parses locale data. A wallet list re-rendering on every
 * SSE event would otherwise build dozens per frame. There are only a handful of
 * distinct scales (0, 2, 6, 8), so the cache is bounded by construction.
 */
const formatterCache = new Map<number, Intl.NumberFormat>();

function formatterFor(maxFrac: number): Intl.NumberFormat {
  let f = formatterCache.get(maxFrac);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { maximumFractionDigits: maxFrac });
    formatterCache.set(maxFrac, f);
  }
  return f;
}

export function fmt(amount: string, maxFrac = 2): string {
  // Blank is checked separately because `Number('')` is `0`, not `NaN`. Without
  // this, a missing or not-yet-loaded amount rendered as a confident "0" — a
  // real balance of nothing, rather than the absence of a value. On a screen
  // showing someone their money that is the wrong thing to assert.
  if (amount.trim() === '') return amount;
  const n = Number(amount);
  if (!Number.isFinite(n)) return amount;
  return formatterFor(maxFrac).format(n);
}

interface WalletsSnapshot {
  wallets: Wallet[];
  netWorthUsd: string;
}

async function fetchWallets(): Promise<WalletsSnapshot> {
  const w = await api.get<{ data: Wallet[] }>('/wallets');
  const nonUsd = [...new Set(w.data.map((x) => x.asset))].filter((a) => a !== 'USD');
  const rates = new Map<string, number>([['USD', 1]]);
  if (nonUsd.length > 0) {
    const pairs = nonUsd.map((a) => `${a}-USD`).join(',');
    const r = await api.get<{ data: Array<{ from: string; rate: string }> }>(
      `/fx/rates?pairs=${pairs}`,
    );
    for (const row of r.data) rates.set(row.from, Number(row.rate));
  }
  let total = 0;
  for (const x of w.data) {
    const rate = rates.get(x.asset) ?? 0;
    total += (Number(x.available) + Number(x.held) + Number(x.pending)) * rate;
  }
  return {
    wallets: w.data,
    netWorthUsd: total.toLocaleString('en-US', { maximumFractionDigits: 2 }),
  };
}

/**
 * Wallets + net worth (USD). Cached and shared across screens by TanStack
 * Query; `<LedgerLive/>` invalidates `qk.wallets` on every `ledger.entry.posted`
 * SSE event, so balances refresh the moment a posting lands (M02 §3).
 */
export function useWallets() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: qk.wallets,
    queryFn: fetchWallets,
    staleTime: 15_000,
    // Rates drift continuously; a slow poll keeps net worth honest even when
    // no ledger activity is happening.
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });

  const reload = useCallback(() => {
    void qc.invalidateQueries({ queryKey: qk.wallets });
  }, [qc]);

  return {
    wallets: q.data?.wallets ?? null,
    netWorthUsd: q.data?.netWorthUsd ?? null,
    error: q.isError ? ('m.w.loadFailed' as const) : null,
    isFetching: q.isFetching,
    reload,
  };
}

/** Per-asset ledger history for the wallet detail screen. */
export function useWalletHistory(asset: string) {
  const q = useQuery({
    queryKey: qk.walletHistory(asset),
    queryFn: async () => (await api.get<{ data: HistoryRow[] }>(`/wallets/${asset}/history`)).data,
    staleTime: 15_000,
    enabled: Boolean(asset),
  });
  return { history: q.data ?? null, error: q.isError ? 'Could not load history.' : null };
}
