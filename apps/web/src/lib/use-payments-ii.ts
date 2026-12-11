'use client';

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { qk as moneyKeys } from './money';
import { pk } from './use-payments';
import {
  autopay,
  bills,
  donations,
  idempotencyKey,
  insights,
  payouts,
  remit,
  savings,
  topups,
  vouchers,
  type AutopayRule,
  type Bill,
  type DeliveryMethod,
  type Pocket,
} from './payments-ii';

/**
 * Query hooks for the M04 surface — bills, auto-pay, top-ups, donations,
 * vouchers, remittance, payouts, savings and insights.
 *
 * Separate from `use-payments.ts` (M03) for the same reason `payments-ii.ts` is
 * separate from `payments.ts`: that file is already long, and the two surfaces
 * have no shared queries. They do share **invalidation**, which is imported
 * rather than re-derived — see below.
 *
 * ## Everything that moves money invalidates the same core
 *
 * A bill payment, a top-up, a donation, a remittance and a savings deposit are
 * different products and identical events: a wallet balance changed and a row
 * appeared in activity. Each mutation therefore calls `invalidateMoved`, which
 * touches `money.wallets`, `pk.activity` and the M04 insights views.
 *
 * Insights are included because P4.9 categorises transactions as they land. A
 * bill paid at 14:00 that does not appear in "where your money went" until the
 * next reload is the kind of staleness that makes people distrust the figures —
 * and distrusted figures are worse than absent ones.
 */

export const mk = {
  billers: (category?: string) => ['billers', category ?? 'all'] as const,
  billsHistory: ['bills', 'history'] as const,
  billsSaved: ['bills', 'saved'] as const,
  bill: (id: string) => ['bills', id] as const,

  autopay: ['autopay'] as const,
  autopayRuns: (id: string) => ['autopay', id, 'runs'] as const,

  operators: (country?: string) => ['topups', 'operators', country ?? 'all'] as const,
  bundles: (operatorId?: string) => ['topups', 'bundles', operatorId ?? 'all'] as const,
  topupHistory: ['topups', 'history'] as const,
  savedNumbers: ['topups', 'saved'] as const,

  causes: ['donations', 'causes'] as const,
  donationHistory: ['donations', 'history'] as const,

  vouchers: ['vouchers'] as const,

  corridors: ['remit', 'corridors'] as const,
  remittance: (id: string) => ['remit', id] as const,
  remittances: ['remit', 'list'] as const,
  remitRecipients: ['remit', 'recipients'] as const,

  batches: ['payouts', 'batches'] as const,
  batch: (id: string) => ['payouts', 'batches', id] as const,
  batchItems: (id: string) => ['payouts', 'batches', id, 'items'] as const,

  pockets: ['savings', 'pockets'] as const,
  pocket: (id: string) => ['savings', 'pockets', id] as const,
  pocketMovements: (id: string) => ['savings', 'pockets', id, 'movements'] as const,
  savingsRules: ['savings', 'rules'] as const,

  spend: (from: string, to: string) => ['insights', 'spend', from, to] as const,
  cashflow: (months: number) => ['insights', 'cashflow', months] as const,
  categories: ['insights', 'categories'] as const,
  budgets: ['insights', 'budgets'] as const,
  categorised: (params: string) => ['insights', 'transactions', params] as const,
};

/**
 * What a completed money movement makes stale.
 *
 * Deliberately a superset of M03's: wallets and activity are shared, and the
 * insights views are M04's own. Over-invalidating here costs a refetch; under-
 * invalidating shows a user a balance that is quietly wrong, so the asymmetry
 * is intentional.
 */
export function invalidateMoved(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: moneyKeys.wallets });
  void qc.invalidateQueries({ queryKey: pk.activity });
  void qc.invalidateQueries({ queryKey: ['insights'] });
}

// --- Bills (screens 35–37) ---------------------------------------------------

export function useBillers(category?: string) {
  const q = useQuery({
    queryKey: mk.billers(category),
    queryFn: () => bills.directory(category as never),
    // The biller directory changes when a biller is onboarded, which is a
    // once-a-week event at most. Five minutes keeps the grid instant on
    // back-navigation without ever being meaningfully wrong.
    staleTime: 5 * 60_000,
  });
  return {
    billers: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load the biller list.' : null,
    refetch: q.refetch,
  };
}

export function useSavedBillers() {
  const q = useQuery({
    queryKey: mk.billsSaved,
    queryFn: () => bills.saved(),
    staleTime: 60_000,
  });
  return { saved: q.data?.data ?? null, isLoading: q.isPending };
}

export function useBillHistory(limit = 20) {
  const q = useQuery({
    queryKey: mk.billsHistory,
    queryFn: () => bills.history(limit),
    staleTime: 30_000,
  });
  return {
    page: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your bill history.' : null,
    refetch: q.refetch,
  };
}

/**
 * Fetch a bill from the biller.
 *
 * A mutation rather than a query even though it reads: it is a `POST` with a
 * side effect on the biller's side, it must not run on mount, and it must not
 * be retried automatically — a biller that rate-limits lookups will lock the
 * consumer number, so a silent background refetch is actively harmful.
 */
export function useFetchBill() {
  return useMutation({
    mutationFn: ({ billerId, reference }: { billerId: string; reference: string }) =>
      bills.fetch(billerId, reference),
    retry: false,
  });
}

export function usePayBill() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (billId: string) => bills.pay(billId),
    retry: false,
    onSuccess: (paid: Bill) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.billsHistory });
      qc.setQueryData(mk.bill(paid.id), paid);
    },
  });
}

export function useSaveBiller() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      billerId,
      reference,
      nickname,
    }: {
      billerId: string;
      reference: string;
      nickname?: string;
    }) => bills.save(billerId, reference, nickname),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.billsSaved }),
  });
}

export function useForgetBiller() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => bills.forget(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.billsSaved }),
  });
}

// --- Auto-pay (screen 38) ----------------------------------------------------

export function useAutopayRules() {
  const q = useQuery({
    queryKey: mk.autopay,
    queryFn: () => autopay.list(),
    staleTime: 30_000,
  });
  return {
    rules: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your auto-pay rules.' : null,
    refetch: q.refetch,
  };
}

export function useAutopayRuns(id: string) {
  const q = useQuery({
    queryKey: mk.autopayRuns(id),
    queryFn: () => autopay.runs(id),
    enabled: Boolean(id),
    staleTime: 30_000,
  });
  return { runs: q.data?.data ?? null, isLoading: q.isPending };
}

export function useCreateAutopay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      billerId: string;
      reference: string;
      maxAmount: string;
      payDaysBefore?: number;
      asset?: string;
    }) =>
      /*
       * The key is generated here, once per submit. Generating it inside
       * `autopay.create` would mint a fresh one on every retry, which is the
       * precise opposite of what an idempotency key is for.
       */
      autopay.create(body, idempotencyKey('autopay')),
    retry: false,
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.autopay }),
  });
}

/**
 * Enable, disable, or re-cap a rule — with an optimistic flip.
 *
 * The toggle is the one control on screen 38 people use casually, and a switch
 * that waits ~300 ms before moving feels broken. So it moves at once and rolls
 * back on failure. Safe here because the mutation is a `PATCH` of a boolean the
 * server owns: the worst case is the switch snapping back with an error, which
 * is exactly what should happen.
 */
export function useUpdateAutopay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: { enabled?: boolean; maxAmount?: string; payDaysBefore?: number };
    }) => autopay.update(id, body),
    retry: false,
    onMutate: async ({ id, body }) => {
      await qc.cancelQueries({ queryKey: mk.autopay });
      const previous = qc.getQueryData(mk.autopay);
      qc.setQueryData(mk.autopay, (old: { data: AutopayRule[] } | undefined) =>
        old
          ? {
              ...old,
              data: old.data.map((r) => {
                if (r.id !== id) return r;
                /*
                 * `enabled` is a *request* field; the rule's visible state is
                 * `status`. Spreading the body straight onto the rule would set
                 * a property nothing renders and leave the switch where it was,
                 * so the optimistic update would optimistically do nothing.
                 */
                const { enabled, ...rest } = body;
                return {
                  ...r,
                  ...rest,
                  ...(enabled === undefined
                    ? {}
                    : { status: enabled ? ('active' as const) : ('paused' as const) }),
                };
              }),
            }
          : old,
      );
      return { previous };
    },
    onError: (_e, _vars, ctx) => {
      if (ctx?.previous !== undefined) qc.setQueryData(mk.autopay, ctx.previous);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: mk.autopay }),
  });
}

export function useDeleteAutopay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => autopay.remove(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.autopay }),
  });
}

// --- Top-ups, donations, vouchers (screens 39–42) ----------------------------

export function useOperators(country?: string) {
  const q = useQuery({
    queryKey: mk.operators(country),
    queryFn: () => topups.operators(country),
    staleTime: 5 * 60_000,
  });
  return {
    operators: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load operators.' : null,
  };
}

export function useBundles(operatorId?: string) {
  const q = useQuery({
    queryKey: mk.bundles(operatorId),
    queryFn: () => topups.bundles(operatorId),
    staleTime: 5 * 60_000,
  });
  return {
    bundles: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load bundles.' : null,
  };
}

export function useSavedNumbers() {
  const q = useQuery({ queryKey: mk.savedNumbers, queryFn: () => topups.numbers(), staleTime: 60_000 });
  return { numbers: q.data?.data ?? null, isLoading: q.isPending };
}

export function useTopupHistory() {
  const q = useQuery({
    queryKey: mk.topupHistory,
    queryFn: () => topups.history(),
    staleTime: 30_000,
  });
  return { page: q.data ?? null, isLoading: q.isPending };
}

/**
 * Longest-prefix operator detection for a number.
 *
 * A query rather than a mutation — it is a pure `GET` and re-running it for the
 * same number should hit cache. Keyed on the number so typing one digit further
 * does not re-detect from scratch; `staleTime: Infinity` because number ranges
 * are allocated by the regulator and do not change between page views.
 */
export function useDetectOperator(msisdn: string) {
  const clean = msisdn.replace(/\s+/g, '');
  const q = useQuery({
    queryKey: ['topups', 'detect', clean] as const,
    queryFn: () => topups.detect(clean),
    // Below eight digits there is not enough prefix to be worth asking about.
    enabled: clean.length >= 8,
    staleTime: Infinity,
    retry: false,
  });
  return { detection: q.data ?? null, isDetecting: q.isFetching };
}

export function useCreateTopup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      msisdn: string;
      asset: string;
      amount?: string;
      bundleId?: string;
      operatorId?: string;
    }) => topups.create(body, idempotencyKey('topup')),
    retry: false,
    onSuccess: () => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.topupHistory });
    },
  });
}

export function useSaveNumber() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ msisdn, label }: { msisdn: string; label: string }) =>
      topups.saveNumber(msisdn, label),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.savedNumbers }),
  });
}

export function useForgetNumber() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => topups.forgetNumber(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.savedNumbers }),
  });
}

export function useDonate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { causeId: string; asset: string; amount: string; anonymous?: boolean }) =>
      donations.donate(body, idempotencyKey('donation')),
    retry: false,
    onSuccess: () => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.donationHistory });
    },
  });
}

export function useVoucherDenominations() {
  const q = useQuery({
    queryKey: ['vouchers', 'denominations'] as const,
    queryFn: () => vouchers.denominations(),
    staleTime: 30 * 60_000,
  });
  return { denominations: q.data?.data ?? null, isLoading: q.isPending };
}

export function useBuyVoucher() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { asset: string; amount: string; note?: string }) =>
      vouchers.buy(body, idempotencyKey('voucher')),
    retry: false,
    onSuccess: () => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.vouchers });
    },
  });
}

export function useRedeemVoucher() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => vouchers.redeem(code),
    retry: false,
    onSuccess: () => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.vouchers });
    },
  });
}

export function useCauses() {
  const q = useQuery({
    queryKey: mk.causes,
    queryFn: () => donations.causes(),
    staleTime: 5 * 60_000,
  });
  return {
    causes: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load causes.' : null,
  };
}

export function useDonationHistory() {
  const q = useQuery({
    queryKey: mk.donationHistory,
    queryFn: () => donations.history(),
    staleTime: 30_000,
  });
  return { page: q.data ?? null, isLoading: q.isPending };
}

export function useVouchers() {
  const q = useQuery({ queryKey: mk.vouchers, queryFn: () => vouchers.mine(), staleTime: 30_000 });
  return {
    page: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load vouchers.' : null,
    refetch: q.refetch,
  };
}

// --- Remittance (screens 43–45) ----------------------------------------------

export function useCorridors() {
  const q = useQuery({
    queryKey: mk.corridors,
    queryFn: () => remit.corridors(),
    staleTime: 5 * 60_000,
  });
  return {
    corridors: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load corridors.' : null,
  };
}

export function useRemittance(id: string) {
  const q = useQuery({
    queryKey: mk.remittance(id),
    queryFn: () => remit.one(id),
    enabled: Boolean(id),
    /*
     * A transfer in flight is polled; a delivered one is not. Polling a
     * terminal record forever is the commonest way a tracking screen becomes
     * the app's largest source of idle requests.
     */
    /*
     * The three terminal states, named exhaustively rather than by exclusion.
     * `compliance_hold` is deliberately *not* here — a held transfer is waiting
     * on a human and will move, so it is the case where a user is most likely to
     * be sitting on this screen watching.
     */
    refetchInterval: (query) => {
      const s = query.state.data?.status;
      return s === 'delivered' || s === 'refunded' || s === 'failed' ? false : 15_000;
    },
  });
  return {
    remittance: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'That transfer could not be found.' : null,
  };
}

/**
 * Price a corridor.
 *
 * A mutation, not a query, and this is the important one: a quote is a **held
 * rate with an expiry**. Modelled as a query it would be cached, refetched on
 * window focus, and deduplicated — so a user returning to the tab would be shown
 * a rate the server had already let lapse, and `QuoteComparison`'s countdown
 * would be counting down something that no longer exists.
 *
 * Explicit, retry-free, and never automatic. The screen re-quotes when the user
 * changes an input or the countdown reaches zero.
 */
export function useQuote() {
  return useMutation({
    mutationFn: (body: { corridorId: string; sendAmount: string; delivery?: DeliveryMethod }) =>
      remit.quote(body),
    retry: false,
  });
}

export function useCreateRemittance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      quoteId: string;
      recipientId?: string;
      recipientName?: string;
      recipientDetail?: string;
      reference?: string;
      saveAs?: string;
    }) => remit.create(body, idempotencyKey('remit')),
    retry: false,
    onSuccess: (r) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.remittances });
      qc.setQueryData(mk.remittance(r.id), r);
    },
  });
}

export function useRemitHistory() {
  const q = useQuery({
    queryKey: mk.remittances,
    queryFn: () => remit.history(),
    staleTime: 30_000,
  });
  return { page: q.data ?? null, isLoading: q.isPending };
}

export function useSaveRecipient() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      corridorId: string;
      nickname: string;
      fullName: string;
      delivery: DeliveryMethod;
      detail: string;
      bankName?: string;
    }) => remit.saveRecipient(body),
    retry: false,
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.remitRecipients }),
  });
}

export function useRenameRecipient() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: { nickname?: string; fullName?: string; bankName?: string };
    }) => remit.renameRecipient(id, body),
    retry: false,
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.remitRecipients }),
  });
}

export function useForgetRecipient() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => remit.forgetRecipient(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.remitRecipients }),
  });
}

/**
 * Saved recipients.
 *
 * Surfaces `error`, unlike the other secondary lists in this file, because on
 * `/remit/recipients` this list *is* the page — a silent failure there renders
 * as "you have no recipients", which is a different and alarming statement.
 * Where the same hook is used as a convenience strip on `/remit`, the caller
 * simply ignores the field.
 */
export function useRemitRecipients() {
  const q = useQuery({
    queryKey: mk.remitRecipients,
    queryFn: () => remit.recipients(),
    staleTime: 60_000,
  });
  return {
    recipients: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your recipients.' : null,
    refetch: q.refetch,
  };
}

// --- Payouts (screens 46–47) -------------------------------------------------

export function usePayoutBatches() {
  const q = useQuery({
    queryKey: mk.batches,
    queryFn: () => payouts.list(),
    staleTime: 15_000,
  });
  return {
    batches: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your batches.' : null,
    refetch: q.refetch,
  };
}

export function usePayoutBatch(id: string) {
  const q = useQuery({
    queryKey: mk.batch(id),
    queryFn: () => payouts.one(id),
    enabled: Boolean(id),
    /*
     * A polling floor beneath the WebSocket, not a replacement for it. The
     * notification gateway pushes `payout.batch.*` and the screen invalidates on
     * receipt; this interval only covers a dropped socket, so it is slow enough
     * to be cheap and stops entirely once the batch is terminal.
     */
    refetchInterval: (query) => {
      const s = query.state.data?.status;
      if (s === undefined) return false;
      return s === 'validating' || s === 'queued' || s === 'processing' ? 5_000 : false;
    },
  });
  return {
    batch: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'That batch could not be found.' : null,
    refetch: q.refetch,
  };
}

/**
 * Upload a CSV as a batch.
 *
 * `retry: false` matters more here than anywhere else in this file. The request
 * carries a derived idempotency key so a *replayed* upload is safe, but an
 * automatic retry on a slow-but-succeeding request would leave the user staring
 * at a spinner while a thousand payments ran. The screen shows the error and
 * lets a human decide.
 */
export function useCreateBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      csv: string;
      asset: string;
      filename?: string;
      requireApproval?: boolean;
      mapping?: Record<string, string>;
    }) => payouts.createFromCsv(body, idempotencyKey('batch')),
    retry: false,
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.batches }),
  });
}

/**
 * Record the second person's decision — approve or reject.
 *
 * One hook for both, because the endpoint is one endpoint and the two outcomes
 * are the two halves of the same act. Splitting them would let a screen offer
 * approve without offering reject, which is how dual approval turns into a
 * rubber stamp.
 */
export function useDecideBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      decision,
      note,
    }: {
      id: string;
      decision: 'approve' | 'reject';
      note?: string;
    }) => payouts.decide(id, decision, idempotencyKey(`batch-${decision}`), note),
    retry: false,
    onSuccess: (b) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.batches });
      qc.setQueryData(mk.batch(b.id), b);
    },
  });
}

export function useRetryBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => payouts.retry(id, idempotencyKey('batch-retry')),
    retry: false,
    onSuccess: (b) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.batchItems(b.id) });
      qc.setQueryData(mk.batch(b.id), b);
    },
  });
}

export function useCancelBatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => payouts.cancel(id),
    retry: false,
    onSuccess: (b) => {
      void qc.invalidateQueries({ queryKey: mk.batches });
      qc.setQueryData(mk.batch(b.id), b);
    },
  });
}

export function usePayoutItems(id: string) {
  const q = useQuery({
    queryKey: mk.batchItems(id),
    queryFn: () => payouts.items(id),
    enabled: Boolean(id),
    staleTime: 5_000,
  });
  return { items: q.data?.data ?? null, isLoading: q.isPending };
}

// --- Savings (screens 54–56) -------------------------------------------------

export function usePockets() {
  const q = useQuery({ queryKey: mk.pockets, queryFn: () => savings.pockets(), staleTime: 30_000 });
  return {
    pockets: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your savings.' : null,
    refetch: q.refetch,
  };
}

export function usePocket(id: string) {
  const q = useQuery({
    queryKey: mk.pocket(id),
    queryFn: () => savings.one(id),
    enabled: Boolean(id),
    staleTime: 15_000,
  });
  return {
    pocket: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'That pocket could not be found.' : null,
  };
}

export function usePocketMovements(id: string) {
  const q = useQuery({
    queryKey: mk.pocketMovements(id),
    queryFn: () => savings.movements(id),
    enabled: Boolean(id),
    staleTime: 15_000,
  });
  return { movements: q.data?.data ?? null, isLoading: q.isPending };
}

export function useSavingsRules() {
  const q = useQuery({ queryKey: mk.savingsRules, queryFn: () => savings.rules(), staleTime: 60_000 });
  return { rules: q.data?.data ?? null, isLoading: q.isPending };
}

/** Deposit or withdraw. Both change a wallet, so both invalidate the core. */
export function usePocketMovement() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      direction,
      amount,
    }: {
      id: string;
      direction: 'deposit' | 'withdraw';
      amount: string;
    }) =>
      direction === 'deposit'
        ? savings.deposit(id, amount, idempotencyKey('pocket-deposit'))
        : savings.withdraw(id, amount, idempotencyKey('pocket-withdraw')),
    retry: false,
    onSuccess: (_r, { id }) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.pockets });
      void qc.invalidateQueries({ queryKey: mk.pocket(id) });
      void qc.invalidateQueries({ queryKey: mk.pocketMovements(id) });
    },
  });
}

export function useCreatePocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof savings.create>[0]) =>
      savings.create(body, idempotencyKey('pocket')),
    retry: false,
    onSuccess: (p: Pocket) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.pockets });
      qc.setQueryData(mk.pocket(p.id), p);
    },
  });
}

/**
 * Open a term deposit.
 *
 * Separate from `useCreatePocket` because it is a different product on a
 * different endpoint (`/savings/deposits`, not `/savings/pockets`) with
 * different, irreversible terms — the money is locked until maturity. Folding
 * both into one hook with an optional `termDays` would make "create a savings
 * goal" and "lock money away for six months" a one-character difference at the
 * call site.
 */
export function useOpenTerm() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; asset: string; principal: string; termDays: number }) =>
      savings.openTerm(body, idempotencyKey('term')),
    retry: false,
    onSuccess: (p: Pocket) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.pockets });
      qc.setQueryData(mk.pocket(p.id), p);
    },
  });
}

/** What a term would pay, before committing. Not cached — inputs change freely. */
export function useProjection() {
  return useMutation({
    mutationFn: ({
      principal,
      termDays,
      asset,
    }: {
      principal: string;
      termDays: number;
      asset?: string;
    }) => savings.project(principal, termDays, asset),
    retry: false,
  });
}

export function useSetSavingsRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof savings.setRule>[0]) => savings.setRule(body),
    retry: false,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: mk.savingsRules });
      void qc.invalidateQueries({ queryKey: mk.pockets });
    },
  });
}

export function useRemoveSavingsRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => savings.removeRule(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: mk.savingsRules }),
  });
}

/**
 * Rename a pocket, or change its goal and target date.
 *
 * `UpdatePocketDto` accepts `name`, `goal` and `targetDate` and nothing else —
 * a term deposit's shape is what was agreed, and the service rejects an attempt
 * to give one a goal. So this is the goal pocket's edit path, and screen 55's
 * "Edit goal" button now reaches something rather than a page that ignored the
 * `?edit=` it was handed.
 */
export function useUpdatePocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: { name?: string; goal?: string; targetDate?: string };
    }) => savings.update(id, body),
    retry: false,
    onSuccess: (p: Pocket) => {
      void qc.invalidateQueries({ queryKey: mk.pockets });
      qc.setQueryData(mk.pocket(p.id), p);
    },
  });
}

export function useClosePocket() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => savings.close(id, idempotencyKey('pocket-close')),
    retry: false,
    onSuccess: (p: Pocket) => {
      invalidateMoved(qc);
      void qc.invalidateQueries({ queryKey: mk.pockets });
      qc.setQueryData(mk.pocket(p.id), p);
    },
  });
}

// --- Insights (screens 17, 56) -----------------------------------------------

/**
 * Categorised transactions, optionally only those the categoriser is unsure of.
 *
 * `review: true` returns the ones below `REVIEW_THRESHOLD` — the rows worth a
 * human's attention. Screen 17 surfaces those first, because asking someone to
 * check nine hundred confident classifications is asking them to check none.
 */
export function useCategorisedTransactions(opts: { review?: boolean; limit?: number } = {}) {
  const key = `${opts.review ? 'review' : 'all'}:${opts.limit ?? 50}`;
  const q = useQuery({
    queryKey: mk.categorised(key),
    queryFn: () => insights.transactions(opts),
    staleTime: 30_000,
  });
  return {
    transactions: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your transactions.' : null,
  };
}

/**
 * Move a transaction to a different category.
 *
 * Invalidates all of `['insights']` rather than one view: a recategorisation
 * changes the donut, the cashflow split, the merchant list and any budget the
 * category feeds. Refetching one and leaving the others is how a user ends up
 * looking at two totals that disagree on the same screen.
 *
 * The service marks the row `source = 'manual'` and a trigger protects it from
 * being overwritten by a later automatic pass — so this is a durable correction,
 * not a suggestion.
 */
export function useRecategorise() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, id, category }: { kind: string; id: string; category: string }) =>
      insights.recategorise(kind, id, category),
    retry: false,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['insights'] }),
  });
}

export function useRemoveBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => insights.removeBudget(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['insights'] }),
  });
}

export function useSpend(from: string, to: string) {
  const q = useQuery({
    queryKey: mk.spend(from, to),
    queryFn: () => insights.spend(from, to),
    enabled: Boolean(from && to),
    staleTime: 60_000,
  });
  return {
    spend: q.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your spending.' : null,
  };
}

export function useCashflow(months = 6) {
  const q = useQuery({
    queryKey: mk.cashflow(months),
    queryFn: () => insights.cashflow(months),
    staleTime: 60_000,
  });
  /*
   * `/insights/cashflow` returns `{ currency, months }`, not the doc 12 §4 list
   * envelope — deliberately, because it is a single analytic object rather than
   * a page of records, and there is nothing to paginate. So this reads `.months`
   * where its neighbours read `.data`.
   */
  return {
    months: q.data?.months ?? null,
    currency: q.data?.currency ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your cashflow.' : null,
  };
}

export function useCategories() {
  const q = useQuery({
    queryKey: mk.categories,
    queryFn: () => insights.categories(),
    // Categories are seeded reference data. They change on a migration, not at
    // runtime, so this is as close to immutable as anything the client fetches.
    staleTime: 30 * 60_000,
  });
  return { categories: q.data?.data ?? null, isLoading: q.isPending };
}

/**
 * Budgets for the current period.
 *
 * No period argument: the service scopes budgets to the current month itself and
 * returns the period on each `Budget`. Accepting one here would imply the client
 * could ask for a different month, which it cannot — an argument that silently
 * does nothing is worse than no argument.
 */
export function useBudgets() {
  const q = useQuery({
    queryKey: mk.budgets,
    queryFn: () => insights.budgets(),
    staleTime: 60_000,
  });
  return {
    budgets: q.data?.data ?? null,
    isLoading: q.isPending,
    error: q.isError ? 'Could not load your budgets.' : null,
  };
}

export function useSetBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Parameters<typeof insights.setBudget>[0]) => insights.setBudget(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['insights'] }),
  });
}
