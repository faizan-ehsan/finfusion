'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, Loader2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Button } from '@/components/ui/button';
import { Amount, ErrorState } from '@/components/pay/shared';
import { TitleFetchCard } from '@/components/pay/title-fetch-card';
import { RailSelector } from '@/components/pay/rail-selector';
import { payments, newIdempotencyKey, railFits, type BankQuoteOption } from '@/lib/payments';
import { ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';

type Step = 'iban' | 'amount' | 'rail' | 'confirm' | 'sending';

/**
 * `/transfer/bank` — send to an IBAN (web screen 31).
 *
 * ## Title fetch is the whole point of this screen
 *
 * An IBAN is 24 characters of noise; nobody can proofread one. Resolving it to
 * an account holder's *name* before the amount is entered is what turns "did I
 * type this right?" into "is this the right person?" — a question a human can
 * actually answer. It is why the flow refuses to continue until the name comes
 * back.
 */
export default function BankTransferPage() {
  const t = useT();
  const router = useRouter();

  const [step, setStep] = useState<Step>('iban');
  const [iban, setIban] = useState('');
  const [title, setTitle] = useState<{
    iban: string;
    formatted: string;
    title: string;
    bankName: string;
    internal: boolean;
  } | null>(null);
  const [fetching, setFetching] = useState(false);
  const [amount, setAmount] = useState('');
  const [asset] = useState('USD');
  const [options, setOptions] = useState<BankQuoteOption[] | null>(null);
  const [rail, setRail] = useState<'instant' | 'wire' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stepUpNeeded, setStepUpNeeded] = useState(false);
  const [idemKey, setIdemKey] = useState<string | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const normalised = iban.replace(/\s+/g, '').toUpperCase();

  useEffect(() => {
    setTitle(null);
    setError(null);
    if (debounce.current) clearTimeout(debounce.current);
    if (normalised.length < 15) return;

    debounce.current = setTimeout(() => {
      setFetching(true);
      payments
        .titleFetch(normalised)
        .then(setTitle)
        .catch((e) =>
          setError(
            e instanceof ApiError && e.status === 400
              ? t('p.bt.badIban')
              : t('p.bt.lookupFailed'),
          ),
        )
        .finally(() => setFetching(false));
    }, 400);

    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [normalised, t]);

  const loadQuote = useCallback(async () => {
    setOptions(null);
    setError(null);
    try {
      const quote = await payments.bankQuote(asset, amount);
      setOptions(quote.rails);
      // Preselect the cheapest rail that can actually carry this amount, rather
      // than the first — the common case should need no decision at all.
      const usable = quote.rails.filter((o) => railFits(o, amount));
      setRail(usable.sort((a, b) => Number(a.fee) - Number(b.fee))[0]?.rail ?? null);
      setStep('rail');
    } catch {
      setError(t('p.bt.quoteFailed'));
    }
  }, [asset, amount, t]);

  const submit = useCallback(async () => {
    if (!rail || !idemKey) return;
    setStep('sending');
    setError(null);
    try {
      const transfer = await payments.sendBank(
        { iban: normalised, asset, amount, rail },
        idemKey,
      );
      router.push(`/transfer/${transfer.id}`);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'step_up_required') {
        setStepUpNeeded(true);
        setStep('confirm');
        return;
      }
      setError(e instanceof ApiError ? e.message : t('p.bt.failed'));
      setStep('confirm');
    }
  }, [rail, idemKey, normalised, asset, amount, router, t]);

  const amountValid = /^\d+(\.\d{1,2})?$/.test(amount) && Number(amount) > 0;
  const selected = options?.find((o) => o.rail === rail);

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.bt.title')} />

      <div className="space-y-6">
        {/* --- IBAN + title fetch ------------------------------------------- */}
        <div>
          <label htmlFor="iban" className="mb-2 block text-sm font-medium">
            {t('p.bt.iban')}
          </label>
          <div className="relative">
            <input
              id="iban"
              value={iban}
              onChange={(e) => setIban(e.target.value)}
              placeholder="PK24 HABB 0000 0012 3456 7890"
              autoComplete="off"
              spellCheck={false}
              dir="ltr"
              disabled={step !== 'iban' && step !== 'amount'}
              className="h-12 w-full rounded-md border border-border bg-bg px-4 pe-11 font-mono text-sm uppercase outline-none focus:border-primary focus:ring-2 focus:ring-primary/25 disabled:opacity-70"
              aria-invalid={Boolean(error && !title)}
            />
            {fetching && (
              <Loader2
                className="absolute end-3.5 top-1/2 h-5 w-5 -translate-y-1/2 animate-spin text-muted"
                aria-label={t('p.bt.looking')}
              />
            )}
          </div>

          <TitleFetchCard loading={false} title={title} error={title ? null : error} />
        </div>

        {/* --- Amount -------------------------------------------------------- */}
        {title && (
          <div className="animate-fade-up">
            <label htmlFor="bank-amount" className="mb-2 block text-sm font-medium">
              {t('p.bt.amount')}
            </label>
            <div className="relative">
              <input
                id="bank-amount"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                onFocus={() => setStep('amount')}
                placeholder="0.00"
                dir="ltr"
                className="h-16 w-full rounded-xl border border-border bg-bg px-4 pe-20 text-center font-display text-3xl font-bold tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              />
              <span className="pointer-events-none absolute end-5 top-1/2 -translate-y-1/2 font-semibold text-muted">
                {asset}
              </span>
            </div>
            {step !== 'rail' && step !== 'confirm' && step !== 'sending' && (
              <Button
                block
                className="mt-4"
                disabled={!amountValid}
                onClick={() => void loadQuote()}
              >
                {t('p.bt.options')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
              </Button>
            )}
          </div>
        )}

        {/* --- Rail selector -------------------------------------------------- */}
        {options && (step === 'rail' || step === 'confirm' || step === 'sending') && (
          <div className="animate-fade-up">
            <RailSelector
              options={options}
              value={rail}
              onChange={setRail}
              asset={asset}
              amount={amount}
            />

            {step === 'rail' && (
              <Button
                block
                size="lg"
                className="mt-4"
                disabled={!rail}
                onClick={() => {
                  setIdemKey(newIdempotencyKey('bank'));
                  setStep('confirm');
                }}
              >
                {t('p.bt.review')}
              </Button>
            )}
          </div>
        )}

        {/* --- Confirm --------------------------------------------------------- */}
        {(step === 'confirm' || step === 'sending') && title && selected && (
          <div className="animate-fade-up space-y-4">
            <div className="rounded-xl border border-border bg-surface p-6 text-center">
              <p className="text-sm text-muted">{t('p.bt.sending')}</p>
              <div className="my-2">
                <Amount value={selected.total} asset={asset} size="lg" />
              </div>
              <p className="text-sm text-muted">{t('p.bt.to')}</p>
              <p className="font-display text-lg font-semibold">{title.title}</p>
              <p className="font-mono text-xs text-muted" dir="ltr">{maskIban(normalised)}</p>
            </div>

            {stepUpNeeded && (
              <StepUpDialog
                reason={t('p.bt.stepUp')}
                onVerified={() => setStepUpNeeded(false)}
                onCancel={() => setStepUpNeeded(false)}
              />
            )}

            {error && <ErrorState message={error} />}

            <div className="flex gap-3">
              <Button variant="outline" block disabled={step === 'sending'} onClick={() => setStep('rail')}>
                {t('p.bt.back')}
              </Button>
              <Button block size="lg" loading={step === 'sending'} onClick={() => void submit()}>
                {t('p.bt.send')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Shows enough of an IBAN to recognise, not enough to transcribe. */
function maskIban(iban: string): string {
  if (iban.length < 8) return iban;
  return `${iban.slice(0, 4)} •••• ${iban.slice(-4)}`;
}