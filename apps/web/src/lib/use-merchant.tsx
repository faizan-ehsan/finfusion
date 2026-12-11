'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { ApiError } from './api';
import { merchantApi, type Merchant, type MerchantSummary, type Mode, type Permission } from './merchant-api';

/**
 * Which business the portal is looking at, in which mode, and what the person
 * looking may do there (P6.10; ADR-016).
 *
 * ## One place decides the business and the mode
 *
 * Every portal query is keyed `['m', merchantId, mode, …]`. Switching business
 * or mode therefore *changes every key*, so no screen can show one business's
 * payments under another's name — the failure a merchant switcher invites when
 * each screen remembers its own id.
 *
 * ## Live mode is earned, not chosen
 *
 * A business that has not passed KYB has no live mode. A stored preference for
 * "live" from another business (or from before a suspension) is ignored rather
 * than obeyed: the effective mode is `test` until `liveEnabled` says otherwise.
 *
 * ## Permissions come from the server
 *
 * `GET /merchants/:id` answers the caller's role and permissions. The nav hides
 * what a role cannot use, but that is courtesy, not security — every route
 * checks again server-side and answers 403 naming the permission.
 */

const MERCHANT_KEY = 'ff_merchant';
const MODE_KEY = 'ff_merchant_mode';

interface MerchantContextValue {
  /** Every business the person belongs to — the switcher's list. */
  businesses: MerchantSummary[];
  /** The current business in full, with the person's role and permissions. */
  merchant: Merchant | null;
  id: string | null;
  mode: Mode;
  setMode: (mode: Mode) => void;
  switchTo: (id: string) => void;
  can: (permission: Permission) => boolean;
  /** Re-reads the business (after KYB, a settings change, a role change). */
  refresh: () => Promise<void>;
  /** True until the list (and, when there is a business, its detail) has loaded. */
  loading: boolean;
  error: unknown;
}

const MerchantContext = createContext<MerchantContextValue | null>(null);

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
}

export function MerchantProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [chosen, setChosen] = useState<string | null>(null);
  const [wantedMode, setWantedMode] = useState<Mode>('test');

  useEffect(() => {
    setChosen(read(MERCHANT_KEY));
    setWantedMode(read(MODE_KEY) === 'live' ? 'live' : 'test');
  }, []);

  const list = useQuery({ queryKey: ['m', 'list'], queryFn: () => merchantApi.list(), staleTime: 60_000 });
  const businesses = useMemo(() => list.data?.data ?? [], [list.data]);
  // Typed out: `businesses[0]` is undefined for someone with no business yet, whatever the index type says.
  const id: string | null = businesses.find((b) => b.id === chosen)?.id ?? (businesses.length > 0 ? businesses[0].id : null);

  const detail = useQuery({ queryKey: ['m', id, 'detail'], queryFn: () => merchantApi.get(id!), enabled: Boolean(id), staleTime: 30_000 });
  const merchant = detail.data ?? null;
  const mode: Mode = wantedMode === 'live' && merchant?.liveEnabled ? 'live' : 'test';

  const switchTo = useCallback((next: string) => {
    setChosen(next);
    write(MERCHANT_KEY, next);
  }, []);

  const setMode = useCallback((next: Mode) => {
    setWantedMode(next);
    write(MODE_KEY, next);
  }, []);

  const permissions = merchant?.permissions;
  const can = useCallback((p: Permission) => Boolean(permissions?.includes(p)), [permissions]);

  const refresh = useCallback(async () => {
    await Promise.all([client.invalidateQueries({ queryKey: ['m', 'list'] }), client.invalidateQueries({ queryKey: ['m', id] })]);
  }, [client, id]);

  const value = useMemo<MerchantContextValue>(
    () => ({
      businesses,
      merchant,
      id,
      mode,
      setMode,
      switchTo,
      can,
      refresh,
      loading: list.isLoading || (Boolean(id) && detail.isLoading),
      error: list.error ?? detail.error ?? null,
    }),
    [businesses, merchant, id, mode, setMode, switchTo, can, refresh, list.isLoading, list.error, detail.isLoading, detail.error],
  );

  return <MerchantContext.Provider value={value}>{children}</MerchantContext.Provider>;
}

export function useM(): MerchantContextValue {
  const ctx = useContext(MerchantContext);
  if (!ctx) throw new Error('useM() outside <MerchantProvider>');
  return ctx;
}

/**
 * A portal query, keyed by business and mode. `fn` receives both, so a screen
 * cannot accidentally ask for one business's data under another's key.
 */
export function useMQ<T>(
  parts: ReadonlyArray<string | number | boolean | null | undefined>,
  fn: (merchantId: string, mode: Mode) => Promise<T>,
  options: Omit<UseQueryOptions<T, unknown, T, readonly unknown[]>, 'queryKey' | 'queryFn'> = {},
) {
  const { id, mode } = useM();
  return useQuery({
    queryKey: ['m', id, mode, ...parts] as const,
    queryFn: () => fn(id!, mode),
    ...options,
    enabled: Boolean(id) && (options.enabled ?? true),
  });
}

/**
 * A portal mutation that refreshes everything about the current business when
 * it succeeds. Coarse on purpose: a refund changes the payment, the order, the
 * balance and the dashboard, and listing which queries each action touches is a
 * list that goes stale the first time a screen is added.
 */
export function useMM<TVars, TResult>(fn: (merchantId: string, mode: Mode, vars: TVars) => Promise<TResult>) {
  const { id, mode } = useM();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: TVars) => fn(id!, mode, vars),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['m', id] });
    },
  });
}

/**
 * What to tell a person when a portal call fails, as a message key and the
 * server's own words where they are the useful part (a validation message names
 * the field and the rule). `null` words means the key says it all.
 */
// The refusal table and `describeError` live in `portal-errors.ts` (P6.11), so
// they can be unit-tested without React; re-exported for the screens' imports.
export { describeError, PORTAL_FAILURE_CODES } from './portal-errors';

export function isStepUp(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'step_up_required';
}
