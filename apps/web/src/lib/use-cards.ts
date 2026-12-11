'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { invalidateMoved } from './use-payments-ii';
import { idempotencyKey } from './payments-ii';
import {
  cardNetwork,
  cards,
  type CardControls,
  type CardDetail,
  type CardType,
  type Channel,
  type LimitWindow,
  type Wallet,
} from './cards';

/**
 * Query hooks for the M05 surface.
 *
 * ## Card mutations invalidate money, not just cards
 *
 * `invalidateMoved` is imported from the M04 hooks rather than re-derived, for
 * the reason that function exists at all: an authorization, a capture, a refund
 * and a chargeback each change a wallet balance and put a row in activity. A
 * card screen that refreshed only its own queries would leave the wallet header
 * showing a balance the user can see is wrong — and a visibly stale number is
 * worse than a slow one, because it teaches people not to trust the figures.
 *
 * The one exception is `useReveal`, which is a mutation that changes nothing.
 * It is a mutation only because it is a POST with a side effect worth auditing.
 */

export const ck = {
  all: ['cards'] as const,
  detail: (id: string) => ['cards', id] as const,
  merchants: ['cards', 'merchants'] as const,
  order: (id: string) => ['cards', id, 'order'] as const,
  transaction: (id: string, authorizationId: string) =>
    ['cards', id, 'transactions', authorizationId] as const,
};

export function useCards() {
  const q = useQuery({ queryKey: ck.all, queryFn: () => cards.list() });
  return { cards: q.data, isLoading: q.isLoading, error: errorOf(q.error), refetch: q.refetch };
}

export function useCard(id: string | undefined) {
  const q = useQuery({
    queryKey: ck.detail(id ?? 'none'),
    queryFn: () => cards.detail(id!),
    enabled: Boolean(id),
    /**
     * A card detail shows live holds and a delivery status the worker advances
     * every fifteen seconds. Ten seconds keeps the tracker moving while someone
     * watches it, which is exactly when they are watching it.
     */
    refetchInterval: 10_000,
  });
  return { detail: q.data, isLoading: q.isLoading, error: errorOf(q.error), refetch: q.refetch };
}

export function useSimMerchants() {
  const q = useQuery({
    queryKey: ck.merchants,
    queryFn: () => cards.merchants(),
    // Seeded rows that never change at runtime.
    staleTime: 60 * 60_000,
  });
  return { merchants: q.data, isLoading: q.isLoading };
}

export function useCreateCard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      type: CardType;
      asset: string;
      artKey?: string;
      label?: string;
      merchantLock?: string;
    }) => cards.create(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.all });
    },
  });
}

/**
 * The PAN and CVV.
 *
 * Deliberately a mutation with no cache. `useQuery` would keep the number in
 * the query cache for as long as the page lived, survive navigation away from
 * the card, and appear in any devtools panel — none of which is acceptable for
 * a card number, and all of which would be invisible in review.
 */
export function useReveal(id: string) {
  return useMutation({ mutationFn: () => cards.reveal(id) });
}

/**
 * Freeze and unfreeze, optimistically (P5.11).
 *
 * The Shared Context Block asks for optimistic UI, and a freeze is the case it
 * exists for: the person pressing it may be looking at a purchase they did not
 * make, and a button that sits spinning while the request travels is the wrong
 * answer to "stop this card now". The badge flips at once; if the server
 * refuses, the previous state comes back and the error is shown.
 *
 * Only the *display* is optimistic. Nothing is spendable or unspendable
 * because of the cache — the server's status is what the network checks — so a
 * rollback can at worst show a badge that was briefly wrong, never a purchase
 * that went through a card the screen said was frozen.
 */
export function useFreeze(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (frozen: boolean) => (frozen ? cards.freeze(id) : cards.unfreeze(id)),
    onMutate: async (frozen: boolean) => {
      await qc.cancelQueries({ queryKey: ck.detail(id) });
      const previous = qc.getQueryData<CardDetail>(ck.detail(id));
      if (previous) {
        qc.setQueryData<CardDetail>(ck.detail(id), {
          ...previous,
          card: { ...previous.card, status: frozen ? 'frozen' : 'active' },
        });
      }
      return { previous };
    },
    onError: (_e, _frozen, context) => {
      if (context?.previous) qc.setQueryData(ck.detail(id), context.previous);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ck.all });
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
  });
}

export function useSetControls(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Partial<CardControls>) => cards.setControls(id, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
  });
}

export function useSetLimits(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (limits: Array<{ window: LimitWindow; mcc?: string; amount: string }>) =>
      cards.setLimits(id, limits),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
  });
}

export function useSetPin(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (pin: string) => cards.setPin(id, pin),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
  });
}

export function useOrderCard(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      recipientName: string;
      line1: string;
      line2?: string;
      city: string;
      postcode: string;
      country: string;
    }) => cards.order(id, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
  });
}

/** One purchase: captures, returns and its timeline. */
export function useCardTransaction(id: string | undefined, authorizationId: string | undefined) {
  const q = useQuery({
    queryKey: ck.transaction(id ?? 'none', authorizationId ?? 'none'),
    queryFn: () => cards.transaction(id!, authorizationId!),
    enabled: Boolean(id && authorizationId),
  });
  return { detail: q.data, isLoading: q.isLoading, error: errorOf(q.error), refetch: q.refetch };
}

// --- Apple Pay / Google Pay (mocked at the adapter) -------------------------

export function useProvisionWallet(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { wallet: Wallet; deviceName: string }) => cards.wallet.provision(id, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
    // A step-up refusal is answered by the dialog, not by retrying.
    retry: false,
  });
}

export function useRemoveWallet(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) => cards.wallet.remove(id, tokenId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(id) });
    },
  });
}

// --- The simulated purchase --------------------------------------------------

/**
 * One `Idempotency-Key` per call of `mutate()`, reused by any retry of it.
 *
 * TanStack Query retries a mutation by calling `mutationFn` again with the
 * *same variables object*, so keying on that object identity is exactly "one
 * key per intent": a retry reuses it, a new click (a new object) gets a new one.
 * Minting unconditionally inside `mutationFn` would hand every retry a fresh key
 * and defeat the header. A WeakMap, so a finished mutation's key is collected
 * with its variables.
 */
const intentKeys = new WeakMap<object, string>();
function keyFor(vars: object, prefix: string): string {
  let key = intentKeys.get(vars);
  if (!key) {
    key = idempotencyKey(prefix);
    intentKeys.set(vars, key);
  }
  return key;
}

export function useAuthorize(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      token: string;
      merchantId: string;
      amount: string;
      asset: string;
      channel: Channel;
    }) => cardNetwork.authorize(body, keyFor(body, 'card-auth')),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(cardId) });
      invalidateMoved(qc);
    },
    // A decline is a business outcome, not an error to retry into.
    retry: false,
  });
}

export function useVerifyThreeDs(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ challengeId, code }: { challengeId: string; code: string }) =>
      cardNetwork.verifyThreeDs(challengeId, code),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(cardId) });
      invalidateMoved(qc);
    },
    retry: false,
  });
}

/** Pay with the phone, in the sandbox. One key per tap, as `useAuthorize`. */
export function useWalletTap(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { tokenId: string; merchantId: string; amount: string }) =>
      cards.wallet.tap(
        cardId,
        vars.tokenId,
        { merchantId: vars.merchantId, amount: vars.amount },
        keyFor(vars, 'card-tap'),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(cardId) });
      invalidateMoved(qc);
    },
    retry: false,
  });
}

export function useDenyThreeDs(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (challengeId: string) => cardNetwork.denyThreeDs(challengeId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ck.detail(cardId) });
    },
    retry: false,
  });
}

export function useReissueChallenge() {
  return useMutation({
    mutationFn: (authorizationId: string) => cardNetwork.reissueChallenge(authorizationId),
    retry: false,
  });
}

/**
 * The merchant's side of a purchase, from the transaction screen: capture,
 * void, refund, dispute. Sandbox affordances — in production the merchant does
 * these, which is M06 — but they are how P05's acceptance walk ("capture →
 * refund → chargeback, each visible in-app") is walked in the app rather than
 * only in a script.
 */
function invalidateTransaction(qc: ReturnType<typeof useQueryClient>, cardId: string) {
  void qc.invalidateQueries({ queryKey: ck.detail(cardId) });
  void qc.invalidateQueries({ queryKey: ['cards', cardId, 'transactions'] });
  invalidateMoved(qc);
}

export function useVoid(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { authorizationId: string }) =>
      cardNetwork.void(vars.authorizationId, keyFor(vars, 'card-void')),
    onSuccess: () => invalidateTransaction(qc, cardId),
  });
}

export function useChargeback(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { captureId: string; reasonCode: string; reason: string; amount?: string }) =>
      cardNetwork.chargeback(
        vars.captureId,
        vars.reasonCode,
        vars.reason,
        vars.amount,
        keyFor(vars, 'card-chargeback'),
      ),
    onSuccess: () => invalidateTransaction(qc, cardId),
  });
}

export function useCapture(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { authorizationId: string; amount?: string }) =>
      cardNetwork.capture(vars.authorizationId, vars.amount, keyFor(vars, 'card-capture')),
    onSuccess: () => invalidateTransaction(qc, cardId),
  });
}

export function useRefund(cardId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { captureId: string; amount?: string; reason?: string }) =>
      cardNetwork.refund(vars.captureId, vars.amount, vars.reason, keyFor(vars, 'card-refund')),
    onSuccess: () => invalidateTransaction(qc, cardId),
  });
}

/** The message a user should read, from whatever the client threw. */
function errorOf(e: unknown): string | null {
  if (!e) return null;
  return e instanceof Error ? e.message : 'Something went wrong.';
}
