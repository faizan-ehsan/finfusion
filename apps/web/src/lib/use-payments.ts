'use client';

import { useCallback } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { qk as moneyKeys } from './money';
import { useAuth } from '@/stores/auth';
import {
  payments,
  newIdempotencyKey,
  type ActivityItem,
  type Page,
  type PaymentLink,
  type RequestItem,
  type Schedule,
  type Transfer,
} from './payments';

/**
 * Query hooks for the payments surface (M03 §3: "TanStack Query + optimistic
 * mutations").
 *
 * ## Why this exists rather than `useEffect` + `fetch` in each screen
 *
 * The screens originally fetched directly, which worked and was wrong. Caching
 * and refetching were the visible cost; the invisible one mattered more — a send
 * had no way to tell the rest of the app that a balance had changed, so the
 * figure on `/home` stayed stale until a reload. P2.12 had already solved that by
 * pairing queries with WebSocket invalidation, and fetching around it quietly
 * un-solved it.
 *
 * Every mutation here therefore ends by invalidating **both** its own list and
 * `qk.wallets`: money moving is the one event that changes something on almost
 * every other screen.
 */

export const pk = {
  activity: ['activity'] as const,
  activityOne: (id: string) => ['activity', id] as const,
  requests: (direction?: string) => ['requests', direction ?? 'all'] as const,
  request: (id: string) => ['requests', id] as const,
  links: ['links'] as const,
  link: (id: string) => ['links', id] as const,
  linkPayments: (id: string) => ['links', id, 'payments'] as const,
  transfers: ['transfers'] as const,
  transfer: (id: string) => ['transfers', id] as const,
  schedules: ['schedules'] as const,
  schedule: (id: string) => ['schedules', id] as const,
  contacts: ['contacts'] as const,
  recents: ['recents'] as const,
};

/** Everything a completed money movement makes stale. */
export function invalidateAfterPayment(qc: QueryClient): void {
  invalidateAfterMovement(qc);
  void qc.invalidateQueries({ queryKey: pk.requests() });
}

function invalidateAfterMovement(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: moneyKeys.wallets });
  void qc.invalidateQueries({ queryKey: pk.activity });
  void qc.invalidateQueries({ queryKey: pk.transfers });
}

// --- Activity -------------------------------------------------------------------

export function useActivity() {
  const q = useQuery({
    queryKey: pk.activity,
    queryFn: () => payments.activity({ limit: 25 }),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });
  return {
    page: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your activity.' : null,
    refetch: q.refetch,
  };
}

export function useActivityItem(id: string) {
  const q = useQuery({
    queryKey: pk.activityOne(id),
    queryFn: () => payments.activityOne(id),
    enabled: Boolean(id),
    staleTime: 15_000,
  });
  return {
    item: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'That transaction could not be found.' : null,
  };
}

// --- Sending ----------------------------------------------------------------------

export interface OptimisticSend {
  to: string;
  displayName: string;
  asset: string;
  amount: string;
  note?: string | undefined;
}

/**
 * A P2P send, shown optimistically (M03 §2: "optimistic send w/ pending→settled,
 * error rollback").
 *
 * The pending row is written straight into the activity cache so the payment
 * appears the instant the button is pressed. On failure `onError` restores the
 * snapshot taken in `onMutate` — a rollback rather than an apology, so a failed
 * send leaves no trace of a payment that never happened.
 *
 * The idempotency key is passed in by the caller, not minted here: it must be
 * stable across retries of the *same* attempt, and a hook that minted its own
 * would produce a fresh key — and therefore a second payment — on every retry.
 */
export function useSendPayment() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: (vars: OptimisticSend & { idempotencyKey: string; }) =>
      payments.send(
        { to: vars.to, asset: vars.asset, amount: vars.amount, note: vars.note },
        vars.idempotencyKey,
      ),

    onMutate: async (vars) => {
      await qc.cancelQueries({ queryKey: pk.activity });
      const previous = qc.getQueryData<Page<ActivityItem>>(pk.activity);

      const optimistic: ActivityItem = {
        id: `optimistic-${vars.idempotencyKey}`,
        kind: 'payment',
        direction: 'out',
        status: 'pending',
        asset: vars.asset,
        amount: vars.amount,
        fee: '0',
        total: vars.amount,
        from: { name: 'You', detail: null, isSelf: true },
        to: { name: vars.displayName, detail: null, isSelf: false },
        counterparty: vars.displayName,
        counterpartyDetail: null,
        note: vars.note ?? null,
        occurredAt: new Date().toISOString(),
        entryId: null,
        category: 'p2p',
      };

      qc.setQueryData<Page<ActivityItem>>(pk.activity, (old) =>
        old ? { ...old, data: [optimistic, ...old.data] } : old,
      );

      return { previous };
    },

    onError: (_err, _vars, context) => {
      // Roll back to exactly what was there before. Leaving the pending row and
      // marking it failed would imply money had moved and then come back.
      if (context?.previous) qc.setQueryData(pk.activity, context.previous);
    },

    onSettled: () => invalidateAfterMovement(qc),
  });
}

// --- Contacts ----------------------------------------------------------------------

/**
 * Favourites and recents for the recipient picker.
 *
 * `enabled: hydrated` is the whole point. The picker used to fetch these in a
 * bare `useEffect` on mount, which fires before the session has been restored —
 * so both calls 401'd, both fell into a `.catch(() => [])`, and every send and
 * request screen showed "No contacts yet" to a user with three saved contacts.
 * Nothing retried, because an empty array is not an error.
 *
 * Waiting for hydration and letting the query layer own retries fixes the race
 * rather than papering over it with a delay.
 */
export function useContacts() {
  const hydrated = useAuth((s) => s.hydrated);

  const favourites = useQuery({
    queryKey: pk.contacts,
    queryFn: () => payments.favorites(),
    enabled: hydrated,
    staleTime: 60_000,
  });
  const recents = useQuery({
    queryKey: pk.recents,
    queryFn: () => payments.recents(),
    enabled: hydrated,
    staleTime: 30_000,
  });
  return {
    favourites: favourites.data?.data ?? null,
    recents: recents.data?.data ?? null,
    // Distinguishes "still waiting" from "asked and got nothing", so the picker
    // can show a skeleton instead of claiming there are no contacts.
    isLoading: !hydrated || favourites.isPending || recents.isPending,
  };
}

// --- Lists ---------------------------------------------------------------------------

export function useLinks() {
  const q = useQuery({
    queryKey: pk.links,
    queryFn: () => payments.links({ limit: 50 }),
    staleTime: 15_000,
  });
  return {
    links: q.data?.data ?? null,
    error: q.isError ? 'Could not load your links.' : null,
  };
}

/**
 * One payment link, for the owner's detail screen.
 *
 * Selected from the list rather than fetched on its own, because **there is no
 * owner endpoint for a single link**. The routes are `GET /links` (list),
 * `GET /links/:id/payments`, `DELETE /links/:id` — and `GET /links/:token`,
 * which is *public* and looks up by token. A `GET /links/{uuid}` therefore fell
 * through to the public route, found no link with that token, and 404'd. The
 * detail screen has shown "That link could not be found" for every link that
 * has ever existed.
 *
 * Adding an owner `GET /links/:id` would collide with the public `:token` route
 * on the same path, and the list already returns the complete `OwnerLinkView`
 * — url, token, paidCount, paidTotal — so there is nothing left to fetch.
 */
export function useLink(id: string) {
  const list = useQuery({
    queryKey: pk.links,
    queryFn: () => payments.links({ limit: 100 }),
    enabled: Boolean(id),
    staleTime: 15_000,
  });
  const paid = useQuery({
    queryKey: pk.linkPayments(id),
    queryFn: () => payments.linkPayments(id),
    enabled: Boolean(id),
  });

  const link = list.data?.data.find((l) => l.linkId === id) ?? null;
  return {
    link,
    payments: paid.data?.data ?? [],
    // Only an answer, not a pending one: saying "not found" while the list is
    // still loading is how a working screen looks broken for a second.
    error: list.isError || (list.isSuccess && !link) ? 'That link could not be found.' : null,
  };
}

export function useSchedules() {
  const q = useQuery({
    queryKey: pk.schedules,
    queryFn: () => payments.schedules({ limit: 50 }),
    staleTime: 15_000,
  });
  return {
    schedules: q.data?.data ?? null,
    error: q.isError ? 'Could not load your scheduled payments.' : null,
  };
}

export function useRequest(id: string) {
  const q = useQuery({
    queryKey: pk.request(id),
    queryFn: () => payments.requestOne(id),
    enabled: Boolean(id),
  });
  return {
    request: q.data ?? null,
    error: q.isError ? 'That request could not be found.' : null,
  };
}

/**
 * A transfer, polled only while it is still moving.
 *
 * `refetchInterval` returns false once the status is terminal, so a tab left
 * open on a settled wire stops making requests — rather than polling forever for
 * something that finished last week.
 */
export function useTransfer(id: string) {
  const q = useQuery({
    queryKey: pk.transfer(id),
    queryFn: () => payments.transfer(id),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const status = (query.state.data)?.status;
      return status && ['settled', 'returned', 'failed'].includes(status) ? false : 3000;
    },
  });
  return {
    transfer: q.data ?? null,
    error: q.isError ? 'That transfer could not be found.' : null,
  };
}

// --- Mutations that change a list ---------------------------------------------------

/** Wraps an action so the affected lists refresh without each caller remembering. */
export function usePaymentAction() {
  const qc = useQueryClient();

  const run = useCallback(
    async <T,>(fn: () => Promise<T>, keys: readonly (readonly unknown[])[] = []): Promise<T> => {
      const result = await fn();
      for (const key of keys) void qc.invalidateQueries({ queryKey: key });
      invalidateAfterMovement(qc);
      return result;
    },
    [qc],
  );

  return { run };
}

export { newIdempotencyKey };
export type { ActivityItem, PaymentLink, RequestItem, Schedule, Transfer };
