'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { CheckCircle2, Globe, Phone, Smartphone, Star, X } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ErrorState, Ltr, RowSkeleton } from '@/components/pay/shared';
import {
  useBundles,
  useCreateTopup,
  useDetectOperator,
  useForgetNumber,
  useOperators,
  useSaveNumber,
  useSavedNumbers,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { Topup } from '@/lib/payments-ii';

/**
 * `/topup` — recharge a phone (web screen 39).
 *
 * ## Detection is a suggestion, never a decision
 *
 * The service does longest-prefix matching and returns `confident`. When it is
 * unsure the picker opens with nothing chosen rather than guessing, because
 * topping up the wrong operator is unrecoverable — the money reaches a real
 * account, just not the intended one. A confident detection is pre-selected and
 * still changeable.
 *
 * ## The number is shown left-to-right in both languages
 *
 * A phone number is a sequence, not a sentence. Rendered in an RTL paragraph it
 * reorders and a user proof-reading their mother's number sees the digits in the
 * wrong order — so it is wrapped in `Ltr`, the same treatment IBANs get.
 */
export default function TopupPage() {
  const t = useT();
  /*
   * `/topup/bundles` hands off here with the choice in the query string. Read as
   * the initial state rather than in an effect: an effect would render the empty
   * form for a frame first, and the user would watch their selection appear
   * after they had already started reading.
   */
  const search = useSearchParams();

  const [msisdn, setMsisdn] = useState('');
  const [operatorId, setOperatorId] = useState<string | null>(search.get('operator'));
  const [amount, setAmount] = useState('');
  const [bundleId, setBundleId] = useState<string | null>(search.get('bundle'));
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Topup | null>(null);
  const [saveLabel, setSaveLabel] = useState('');

  const { detection, isDetecting } = useDetectOperator(msisdn);
  const { operators, isLoading: loadingOps } = useOperators();
  const { numbers } = useSavedNumbers();
  const { bundles } = useBundles(operatorId ?? undefined);

  const create = useCreateTopup();
  const saveNumber = useSaveNumber();
  const forgetNumber = useForgetNumber();

  // Detection proposes; an explicit choice always wins.
  const effectiveOperatorId = operatorId ?? (detection?.confident ? detection.operator?.id : null);
  const operator = operators?.find((o) => o.id === effectiveOperatorId) ?? null;

  const bundle = bundles?.find((b) => b.id === bundleId) ?? null;
  const payable = bundle ? bundle.price : amount;

  const min = operator ? Number(operator.minAmount) : null;
  const max = operator ? Number(operator.maxAmount) : null;
  const amountNumber = Number(amount);
  const amountWrong =
    !bundle &&
    amount !== '' &&
    (!Number.isFinite(amountNumber) ||
      (min !== null && amountNumber < min) ||
      (max !== null && amountNumber > max));

  const ready =
    msisdn.replace(/\s+/g, '').length >= 8 &&
    effectiveOperatorId !== null &&
    payable !== '' &&
    !amountWrong;

  const submit = () => {
    setError(null);
    create.mutate(
      {
        msisdn: msisdn.replace(/\s+/g, ''),
        asset: 'PKR',
        operatorId: effectiveOperatorId ?? undefined,
        ...(bundle ? { bundleId: bundle.id } : { amount }),
      },
      {
        onSuccess: setDone,
        onError: (e) =>
          setError(e instanceof ApiError ? e.message : t('topup.failed')),
      },
    );
  };

  const restart = () => {
    setDone(null);
    setMsisdn('');
    setOperatorId(null);
    setAmount('');
    setBundleId(null);
    setSaveLabel('');
    create.reset();
  };

  // --- State: done -----------------------------------------------------------
  if (done) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('topup.sent')} back="/home" />

        <div className="rounded-xl border border-success/30 bg-success/10 p-6 text-center animate-scale-in">
          <CheckCircle2 className="mx-auto h-10 w-10 text-success" aria-hidden />
          <p className="mt-3 text-lg font-semibold text-text">
            {Number(done.total).toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}{' '}
            {done.asset}
          </p>
          <p className="mt-1 text-sm text-muted">
            sent to <Ltr className="font-medium text-text">{done.msisdn}</Ltr> on{' '}
            {done.operatorName}
            {done.bundleName && ` · ${done.bundleName}`}
          </p>
        </div>

        {/* Offered after success, not before: asking someone to name a number
            they have not yet topped up is asking them to do admin first. */}
        {!numbers?.some((n) => n.msisdn === done.msisdn) && (
          <form
            className="mt-5 flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              saveNumber.mutate({ msisdn: done.msisdn, label: saveLabel });
              setSaveLabel('');
            }}
          >
            <Field
              label={t('topup.saveNumber')}
              value={saveLabel}
              onChange={(e) => setSaveLabel(e.target.value)}
              hint={t('topup.saveNumberHint')}
              className="flex-1"
            />
            <Button type="submit" variant="outline" disabled={!saveLabel || saveNumber.isPending}>
              {t('action.save')}
            </Button>
          </form>
        )}

        <Button block className="mt-5" onClick={restart}>
          {t('topup.another')}
        </Button>
      </div>
    );
  }

  // --- State: selecting / paying ---------------------------------------------
  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('topup.title')} />

      {error && <ErrorState message={error} />}

      {numbers && numbers.length > 0 && (
        <section aria-labelledby="saved-numbers" className="mb-5">
          <h2 id="saved-numbers" className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-text">
            <Star className="h-4 w-4 text-accent" aria-hidden /> {t('topup.savedNumbers')}
          </h2>
          <ul className="flex flex-wrap gap-2">
            {numbers.map((n) => (
              <li key={n.id} className="flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    setMsisdn(n.msisdn);
                    if (n.operatorId) setOperatorId(n.operatorId);
                  }}
                  className={cn(
                    'rounded-s-full border border-e-0 border-border bg-surface py-1.5 pe-2 ps-3 text-sm transition-colors',
                    'hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    msisdn === n.msisdn && 'border-primary bg-primary/10 text-primary',
                  )}
                >
                  <span className="font-medium">{n.label}</span>
                </button>
                <button
                  type="button"
                  onClick={() => forgetNumber.mutate(n.id)}
                  aria-label={`Remove ${n.label}`}
                  className="rounded-e-full border border-border bg-surface py-1.5 pe-3 ps-1 text-muted transition-colors hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Field
        label={t('topup.phone')}
        value={msisdn}
        onChange={(e) => {
          setMsisdn(e.target.value);
          setOperatorId(null);
          setBundleId(null);
        }}
        hint={t('topup.phoneHint')}
        leftIcon={<Phone className="h-4 w-4" aria-hidden />}
        inputMode="tel"
        autoComplete="tel"
      />

      {isDetecting && <p className="mt-2 text-xs text-muted">{t('topup.detecting')}</p>}

      {detection && !detection.confident && msisdn.length >= 8 && (
        <p className="mt-2 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
          {t('topup.unsureNetwork')}
        </p>
      )}

      {detection?.international && (
        <p className="mt-2 flex items-center gap-2 rounded-lg bg-info/10 px-3 py-2 text-sm text-info">
          <Globe className="h-4 w-4 shrink-0" aria-hidden /> {t('topup.international')}
        </p>
      )}

      <fieldset className="mt-5">
        <legend className="mb-2 text-sm font-semibold text-text">{t('topup.network')}</legend>
        {loadingOps && <RowSkeleton rows={2} />}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {(operators ?? []).map((o) => (
            <button
              key={o.id}
              type="button"
              onClick={() => {
                setOperatorId(o.id);
                setBundleId(null);
              }}
              aria-pressed={effectiveOperatorId === o.id}
              className={cn(
                'flex items-center gap-2 rounded-lg border p-3 text-start text-sm transition-all',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                effectiveOperatorId === o.id
                  ? 'border-primary bg-primary/5 font-semibold text-primary shadow-e1'
                  : 'border-border bg-surface text-text hover:bg-surface-2',
              )}
            >
              <Smartphone className="h-4 w-4 shrink-0" aria-hidden />
              <span className="truncate">{o.name}</span>
            </button>
          ))}
        </div>
      </fieldset>

      {operator && (
        <>
          {bundles && bundles.length > 0 && (
            <fieldset className="mt-5">
              <legend className="mb-2 flex items-center justify-between gap-2 text-sm font-semibold text-text">
                <span>{t('topup.bundles')}</span>
                <Link
                  href={`/topup/bundles?operator=${operator.id}`}
                  className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                >
                  {t('topup.seeAll')}
                </Link>
              </legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {bundles.slice(0, 4).map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => {
                      setBundleId(bundleId === b.id ? null : b.id);
                      setAmount('');
                    }}
                    aria-pressed={bundleId === b.id}
                    className={cn(
                      'rounded-lg border p-3 text-start transition-all',
                      'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      bundleId === b.id
                        ? 'border-primary bg-primary/5 shadow-e1'
                        : 'border-border bg-surface hover:bg-surface-2',
                    )}
                  >
                    <span className="block text-sm font-semibold text-text">{b.name}</span>
                    <span className="block text-xs text-muted">{b.summary}</span>
                    <span className="mt-1 block text-sm font-bold tabular-nums text-text">
                      {Number(b.price).toLocaleString()} PKR
                      <span className="ms-1 text-xs font-normal text-muted">
                        · {b.validityDays} days
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </fieldset>
          )}

          {!bundle && (
            <div className="mt-5">
              <Field
                label={t('topup.orAmount')}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                hint={
                  min !== null && max !== null
                    ? t('p.x.between', { min: min.toLocaleString('en-US'), max: max.toLocaleString('en-US') })
                    : undefined
                }
                error={
                  amountWrong
                    ? t('p.x.topupRange', { min: min?.toLocaleString('en-US') ?? '', max: max?.toLocaleString('en-US') ?? '' })
                    : null
                }
                inputMode="decimal"
              />
            </div>
          )}
        </>
      )}

      <Button block className="mt-6" disabled={!ready || create.isPending} onClick={submit}>
        {create.isPending
          ? t('p.x.sending')
          : payable
            ? t('p.x.topupAmount', { amount: Number(payable).toLocaleString('en-US') })
            : t('p.x.topup')}
      </Button>
    </div>
  );
}
