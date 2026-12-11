'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { ArrowRight, Check, Loader2, Pencil } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Button } from '@/components/ui/button';
import { RecipientPicker } from '@/components/pay/recipient-picker';
import { Amount, ErrorState, formatDateTime } from '@/components/pay/shared';
import { payments, newIdempotencyKey, type ResolvedRecipient } from '@/lib/payments';
import { useSendPayment } from '@/lib/use-payments';
import { useWallets } from '@/lib/money';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

type Step = 'who' | 'amount' | 'confirm' | 'sending' | 'done';

/**
 * `/send` — P2P transfer (web screen 25).
 *
 * ## Why the amount step comes after the recipient
 *
 * The alternative — one long form — lets someone fill in an amount, then a
 * handle, then confirm without ever really reading the name. Splitting it means
 * the resolved name is on screen alone, at the moment it matters, and again on
 * the confirmation. A payment is irreversible; the flow should make it hard to
 * send to the wrong person and easy to send to the right one.
 *
 * ## The idempotency key is minted once per attempt, not per render
 *
 * If it were regenerated on re-render, a retry after a network wobble would be a
 * *second payment* rather than a replay. It is minted when the user reaches the
 * confirm step and reused for every retry of that same confirmation.
 */
export default function SendPage() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-lg px-4 py-8" aria-busy />}>
      <SendFlow />
    </Suspense>
  );
}

function SendFlow() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();

  const [step, setStep] = useState<Step>('who');
  const [recipient, setRecipient] = useState<ResolvedRecipient | null>(null);
  const [handle, setHandle] = useState('');
  // Fixed for now: the send flow is USD-only until multi-asset send lands.
  const [asset] = useState('USD');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [available, setAvailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stepUpNeeded, setStepUpNeeded] = useState(false);
  const [result, setResult] = useState<{ id: string; amount: string; asset: string } | null>(null);
  const [idemKey, setIdemKey] = useState<string | null>(null);
  const send = useSendPayment();
  const { wallets } = useWallets();

  // A scanned code or a "pay again" lands here with the recipient prefilled.
  const prefill = params.get('to');
  useEffect(() => {
    if (!prefill || recipient) return;
    void payments
      .resolve(prefill)
      .then((r) => {
        setRecipient(r);
        setHandle(prefill);
        setStep('amount');
      })
      .catch(() => setError(t('p.send.notFound', { handle: prefill })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` changes with the language; the lookup does not need repeating
  }, [prefill, recipient]);

  // From the shared wallets query rather than its own fetch: the same cache the
  // rest of the app reads, so it is already warm and stays correct after a send.
  useEffect(() => {
    if (!wallets) return;
    setAvailable(wallets.find((w) => w.asset === asset)?.available ?? '0');
  }, [wallets, asset]);

  const numericAmount = Number(amount || '0');
  const overBalance = available !== null && numericAmount > Number(available);
  const amountValid = /^\d+(\.\d{1,8})?$/.test(amount) && numericAmount > 0 && !overBalance;

  const goConfirm = useCallback(() => {
    // Minted here — once per attempt — so every retry of this confirmation is a
    // replay rather than a new payment.
    setIdemKey(newIdempotencyKey('send'));
    setError(null);
    setStepUpNeeded(false);
    setStep('confirm');
  }, []);

  const submit = useCallback(async () => {
    if (!recipient || !idemKey) return;
    setStep('sending');
    setError(null);
    try {
      // Goes through the mutation so the payment appears in the activity cache
      // immediately and, on settlement, invalidates the wallet query — which is
      // what keeps the balance on /home honest without a reload.
      const payment = await send.mutateAsync({
        to: handle,
        displayName: recipient.displayName,
        asset,
        amount,
        note: note || undefined,
        idempotencyKey: idemKey,
      });
      setResult({ id: payment.id, amount: payment.amount, asset: payment.asset });
      setStep('done');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'step_up_required') {
        // Not an error the user caused — it is the system asking them to prove
        // it is them, so it reads as a prompt rather than a failure.
        setStepUpNeeded(true);
        setStep('confirm');
        return;
      }
      setError(e instanceof ApiError && e.status < 500 ? e.message : t('p.send.failed'));
      setStep('confirm');
    }
  }, [recipient, idemKey, handle, asset, amount, note, send, t]);

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.send.title')} />

      <StepRail step={step} />

      {step === 'who' && (
        <section aria-labelledby="who-h" className="animate-fade-up">
          <h2 id="who-h" className="sr-only">
            {t('p.send.who')}
          </h2>
          {error && <ErrorState message={error} />}
          <RecipientPicker
            onScan={() => router.push('/scan?next=/send')}
            onPick={(r, h) => {
              setRecipient(r);
              setHandle(h);
              setStep('amount');
            }}
          />
        </section>
      )}

      {step === 'amount' && recipient && (
        <section aria-labelledby="amount-h" className="animate-fade-up space-y-6">
          <h2 id="amount-h" className="sr-only">
            {t('p.send.amountH')}
          </h2>

          <RecipientChip recipient={recipient} onChange={() => setStep('who')} />

          <div>
            <label htmlFor="amount" className="mb-2 block text-sm font-medium">
              {t('p.send.howMuch')}
            </label>
            <div className="relative">
              <input
                id="amount"
                inputMode="decimal"
                autoFocus
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                placeholder="0.00"
                dir="ltr"
                className={cn(
                  'h-20 w-full rounded-xl border bg-bg px-4 pe-24 text-center font-display text-4xl font-bold tabular-nums outline-none transition-all',
                  overBalance
                    ? 'border-danger focus:ring-2 focus:ring-danger/30'
                    : 'border-border focus:border-primary focus:ring-2 focus:ring-primary/25',
                )}
                aria-describedby="balance-hint"
                aria-invalid={overBalance}
              />
              <span className="pointer-events-none absolute end-5 top-1/2 -translate-y-1/2 font-display text-xl font-semibold text-muted">
                {asset}
              </span>
            </div>
            <p
              id="balance-hint"
              className={cn('mt-2 text-sm', overBalance ? 'text-danger' : 'text-muted')}
            >
              {available === null
                ? t('p.send.checking')
                : overBalance
                  ? t('p.send.over', { amount: available, asset })
                  : t('p.send.available', { amount: available, asset })}
            </p>
          </div>

          <div>
            <label htmlFor="note" className="mb-2 block text-sm font-medium">
              {t('p.send.note')} <span className="font-normal text-muted">{t('p.send.optional')}</span>
            </label>
            <input
              id="note"
              value={note}
              maxLength={140}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('p.send.notePh')}
              className="h-12 w-full rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
            <p className="mt-1.5 text-xs text-muted">
              {t('p.send.noteHint')}
            </p>
          </div>

          <Button block size="lg" disabled={!amountValid} onClick={goConfirm}>
            {t('p.send.review')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
          </Button>
        </section>
      )}

      {(step === 'confirm' || step === 'sending') && recipient && (
        <section aria-labelledby="confirm-h" className="animate-fade-up space-y-6">
          <h2 id="confirm-h" className="sr-only">
            {t('p.send.confirmH')}
          </h2>

          <div className="rounded-xl border border-border bg-surface p-6 text-center">
            <p className="text-sm text-muted">{t('p.send.youSend')}</p>
            <div className="my-3">
              <Amount value={amount} asset={asset} size="hero" />
            </div>
            <p className="text-sm text-muted">{t('p.send.to')}</p>
            <p className="mt-1 font-display text-lg font-semibold">{recipient.displayName}</p>
            <p className="text-sm text-muted" dir="ltr">
              {recipient.tag ? `@${recipient.tag}` : handle}
            </p>
            {note && <p className="mt-4 rounded-md bg-surface-2 p-3 text-sm">“{note}”</p>}
          </div>

          <dl className="space-y-2 rounded-lg border border-border p-4 text-sm">
            <Row label={t('p.send.amount')} value={`${amount} ${asset}`} />
            {/* Named even when zero: "no fee" is information, and a row that
                appears only sometimes makes people wonder what else is hidden. */}
            <Row label={t('p.send.fee')} value={`0.00 ${asset}`} muted />
            <div className="border-t border-border pt-2">
              <Row label={t('p.send.total')} value={`${amount} ${asset}`} bold />
            </div>
          </dl>

          {stepUpNeeded && (
            <StepUpDialog
              reason={t('p.send.stepUp', { name: recipient.displayName })}
              // Verifying does not send the money — it clears the obstacle and
              // hands the decision back. Auto-sending here would mean a code
              // typed to *check identity* also authorised a payment the user
              // had one more chance to reconsider.
              onVerified={() => setStepUpNeeded(false)}
              onCancel={() => setStepUpNeeded(false)}
            />
          )}

          {error && <ErrorState message={error} />}

          <div className="flex gap-3">
            <Button
              variant="outline"
              block
              disabled={step === 'sending'}
              onClick={() => setStep('amount')}
            >
              {t('action.back')}
            </Button>
            <Button block size="lg" loading={step === 'sending'} onClick={() => void submit()}>
              {step === 'sending' ? t('p.send.sending') : t('p.send.send', { amount, asset })}
            </Button>
          </div>
        </section>
      )}

      {step === 'done' && result && recipient && (
        <section className="animate-scale-in space-y-6 text-center" aria-live="polite">
          <div className="mx-auto grid h-20 w-20 place-items-center rounded-full bg-success/12">
            <Check className="h-10 w-10 text-success" aria-hidden />
          </div>
          <div>
            <h2 className="font-display text-2xl font-bold">{t('p.send.sent')}</h2>
            <p className="mt-1 text-muted">
              {t('p.send.sentTo', { amount: result.amount, asset: result.asset, name: recipient.displayName })}
            </p>
            <p className="mt-1 text-xs text-muted">{formatDateTime(new Date().toISOString())}</p>
          </div>
          <div className="flex flex-col gap-2">
            <Button block onClick={() => router.push(`/activity/${result.id}`)}>
              {t('p.send.receipt')}
            </Button>
            <Button variant="outline" block onClick={() => router.push('/home')}>
              {t('action.done')}
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}

function RecipientChip({
  recipient,
  onChange,
}: {
  recipient: ResolvedRecipient;
  onChange: () => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-surface p-3">
      <div className="grid h-10 w-10 place-items-center rounded-full bg-gradient-brand text-sm font-bold text-white">
        {recipient.displayName
          .split(/\s+/)
          .slice(0, 2)
          .map((p) => p[0]?.toUpperCase())
          .join('')}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{recipient.displayName}</p>
        <p className="truncate text-sm text-muted" dir="ltr">
          {recipient.tag ? `@${recipient.tag}` : ''}
        </p>
      </div>
      <button
        onClick={onChange}
        className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm font-medium text-primary hover:bg-surface-2"
      >
        <Pencil className="h-3.5 w-3.5" aria-hidden /> {t('p.send.change')}
      </button>
    </div>
  );
}

function Row({
  label,
  value,
  muted,
  bold,
}: {
  label: string;
  value: string;
  muted?: boolean;
  bold?: boolean;
}) {
  return (
    <div className="flex items-center justify-between">
      <dt className={cn(muted ? 'text-muted' : '', bold && 'font-semibold')}>{label}</dt>
      <dd dir="ltr" className={cn('tabular-nums', muted && 'text-muted', bold && 'font-semibold')}>
        {value}
      </dd>
    </div>
  );
}

/** Where the user is in the flow — three dots, not a wizard chrome. */
function StepRail({ step }: { step: Step }) {
  const t = useT();
  const order: Step[] = ['who', 'amount', 'confirm'];
  const index = step === 'sending' || step === 'done' ? 2 : order.indexOf(step);
  if (step === 'done') return null;
  return (
    <ol className="mb-6 flex items-center gap-2" aria-label={t('p.send.progress')}>
      {order.map((s, i) => (
        <li key={s} className="flex flex-1 items-center gap-2">
          <span
            className={cn(
              'h-1.5 flex-1 rounded-full transition-colors duration-300',
              i <= index ? 'bg-primary' : 'bg-surface-2',
            )}
            aria-current={i === index ? 'step' : undefined}
          />
        </li>
      ))}
      <span className="sr-only">
        {t('p.send.step', { n: index + 1 })}
      </span>
    </ol>
  );
}

void Loader2;