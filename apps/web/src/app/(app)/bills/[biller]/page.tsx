'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { CheckCircle2, Download, Star } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ErrorState } from '@/components/pay/shared';
import { BillDetailCard } from '@/components/bills/bill-detail-card';
import {
  useBillers,
  useFetchBill,
  usePayBill,
  useSaveBiller,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { Bill } from '@/lib/payments-ii';

/**
 * `/bills/[biller]` — look a bill up and pay it (web screen 36).
 *
 * States, as the screens doc names them: fetching → details → paying → paid.
 *
 * ## The reference field is validated against the biller, not against a regex
 *
 * Each biller publishes `referenceLength` and a `referenceHint`. A 14-digit
 * K-Electric reference and a 10-digit SNGPL one are both "a number", and a
 * shared rule would either reject valid input or accept a transposition. The
 * check here is a length check with the biller's own hint shown beneath it —
 * enough to catch a typo before a round-trip, not enough to pretend we can
 * validate someone else's checksum.
 *
 * ## Paying is the last step and it is not reversible
 *
 * So the pay button carries the total, not the word "Confirm". A button that
 * says what it will do is the cheapest safeguard there is, and it survives a
 * user who has stopped reading the screen above it.
 */
export default function BillPayPage() {
  const t = useT();
  const params = useParams<{ biller: string }>();
  const search = useSearchParams();
  const router = useRouter();

  const billerId = params.biller;
  const prefill = search.get('reference') ?? '';

  const { billers } = useBillers();
  const biller = billers?.find((b) => b.id === billerId) ?? null;

  const [reference, setReference] = useState(prefill);
  const [bill, setBill] = useState<Bill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveIt, setSaveIt] = useState(false);

  const fetchBill = useFetchBill();
  const payBill = usePayBill();
  const saveBiller = useSaveBiller();

  /*
   * The current fallback message, held in a ref.
   *
   * `t` is rebuilt whenever the locale changes, so listing it in the effect
   * below would re-run the auto-fetch every time somebody toggles the language —
   * re-requesting a bill from the biller as a side effect of switching to Urdu.
   * The ref gives the handler today's wording without making the effect depend
   * on it.
   */
  const failMessage = useRef(t('bills.reachFailed'));
  failMessage.current = t('bills.reachFailed');

  /*
   * A reference arriving in the URL comes from a saved biller, which means the
   * user has already chosen this bill — so look it up rather than showing them
   * a form pre-filled with their own data and asking them to press Continue.
   */
  useEffect(() => {
    if (prefill && !bill && !fetchBill.isPending && fetchBill.isIdle) {
      fetchBill.mutate(
        { billerId, reference: prefill },
        { onSuccess: setBill, onError: (e) => setError(message(e, failMessage.current)) },
      );
    }
  }, [prefill, billerId, bill, fetchBill]);

  const tooShort =
    biller !== null && reference.length > 0 && reference.length !== biller.referenceLength;

  const lookUp = () => {
    setError(null);
    fetchBill.mutate(
      { billerId, reference },
      { onSuccess: setBill, onError: (e) => setError(message(e, t('bills.reachFailed'))) },
    );
  };

  const pay = () => {
    if (!bill) return;
    setError(null);
    payBill.mutate(bill.id, {
      onSuccess: (paid) => {
        setBill(paid);
        if (saveIt && biller) {
          // Best-effort: the payment succeeded and that is what matters. A
          // failure to remember the biller must not be reported as a failure
          // to pay the bill.
          saveBiller.mutate({ billerId, reference });
        }
      },
      onError: (e) => setError(message(e, t('bills.reachFailed'))),
    });
  };

  const paid = bill?.status === 'paid';

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={biller?.name ?? t('bills.title')} back="/bills" />

      {error && <ErrorState message={error} onRetry={bill ? undefined : lookUp} />}

      {/* --- State: entering / fetching --------------------------------- */}
      {!bill && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            lookUp();
          }}
          className="flex flex-col gap-4"
        >
          <Field
            label={t('bills.reference')}
            value={reference}
            onChange={(e) => setReference(e.target.value.trim())}
            hint={
              biller
                ? `${biller.referenceHint} · ${t('admin.digits', { count: biller.referenceLength })}`
                : t('bills.referenceHint')
            }
            error={tooShort ? t('bills.referenceLength', { count: biller?.referenceLength ?? 0 }) : null}
            inputMode="numeric"
            autoComplete="off"
            autoFocus={!prefill}
          />

          <Button
            type="submit"
            block
            disabled={reference.length === 0 || tooShort || fetchBill.isPending}
          >
            {fetchBill.isPending ? t('bills.fetching') : t('bills.fetch')}
          </Button>
        </form>
      )}

      {/* --- State: details / paying / paid ----------------------------- */}
      {bill && (
        <>
          {paid && (
            <div
              role="status"
              className="mb-4 flex items-center gap-3 rounded-xl border border-success/30 bg-success/10 px-4 py-3 animate-scale-in"
            >
              <CheckCircle2 className="h-5 w-5 shrink-0 text-success" aria-hidden />
              <p className="text-sm font-medium text-success">
                {t('bills.paid', { biller: bill.billerName })}
              </p>
            </div>
          )}

          <BillDetailCard
            bill={bill}
            footer={
              paid ? (
                <div className="flex flex-col gap-2">
                  <Button
                    variant="outline"
                    block
                    onClick={() => router.push(`/receipts/${bill.entryId ?? bill.id}`)}
                  >
                    <Download className="h-4 w-4" aria-hidden /> {t('bills.viewReceipt')}
                  </Button>
                  <Button variant="ghost" block onClick={() => router.push('/bills')}>
                    {t('bills.payAnother')}
                  </Button>
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-text">
                    <input
                      type="checkbox"
                      checked={saveIt}
                      onChange={(e) => setSaveIt(e.target.checked)}
                      className="size-4 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
                    />
                    <Star className="h-4 w-4 text-accent" aria-hidden />
                    {t('bills.remember')}
                  </label>

                  <Button block onClick={pay} disabled={payBill.isPending}>
                    {payBill.isPending
                      ? t('bills.paying')
                      : t('bills.pay', {
                          amount: `${Number(bill.total).toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })} ${bill.asset}`,
                        })}
                  </Button>

                  <Button
                    variant="ghost"
                    block
                    onClick={() => {
                      setBill(null);
                      setError(null);
                      fetchBill.reset();
                    }}
                    disabled={payBill.isPending}
                  >
                    {t('bills.differentReference')}
                  </Button>
                </div>
              )
            }
          />
        </>
      )}
    </div>
  );
}

/**
 * A biller's own words when it gave them, ours otherwise.
 *
 * "No bill outstanding for this reference" from the biller is far more useful
 * than "Something went wrong", and it is the single most common non-success
 * outcome of this screen. The fallback is passed in rather than hardcoded so it
 * can be translated — this helper sits outside the component and therefore
 * outside `useT`.
 */
function message(e: unknown, fallback: string): string {
  return e instanceof ApiError ? e.message : fallback;
}
