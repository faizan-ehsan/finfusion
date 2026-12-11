'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowRight, Globe2, Users } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ErrorState, Ltr, RowSkeleton } from '@/components/pay/shared';
import { QuoteComparison } from '@/components/remit/quote-comparison';
import {
  useCorridors,
  useCreateRemittance,
  useQuote,
  useRemitRecipients,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { Corridor, QuoteOption } from '@/lib/payments-ii';

/**
 * `/remit` — send money abroad (web screen 43).
 *
 * States: quoting → confirm. The doc's note is "Wise-style transparency", which
 * `QuoteComparison` carries: every option shows fee, rate, mid-market rate, our
 * spread, and what actually arrives.
 *
 * ## Quoting is debounced, and re-quoting is explicit
 *
 * Each keystroke in the amount field could mint a held rate on the server. So
 * the request waits 500 ms after typing stops. When the held rate lapses,
 * `QuoteComparison` calls `onExpire` and this screen re-quotes rather than
 * leaving stale numbers on screen — a user confirming against an expired quote
 * is the single most common "the amount changed" complaint in remittance.
 *
 * ## Saved recipients pre-fill; they never auto-send
 *
 * Choosing a saved recipient fills the name and detail and leaves the confirm
 * button where it was. Cross-border transfers are the least reversible thing
 * this app does.
 */
export default function RemitPage() {
  const t = useT();
  const router = useRouter();
  const { corridors, isLoading, error } = useCorridors();
  const { recipients } = useRemitRecipients();

  const quote = useQuote();
  const create = useCreateRemittance();

  const [corridor, setCorridor] = useState<Corridor | null>(null);
  const [amount, setAmount] = useState('');
  const [options, setOptions] = useState<QuoteOption[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const [recipientId, setRecipientId] = useState<string | null>(null);
  const [recipientName, setRecipientName] = useState('');
  const [recipientDetail, setRecipientDetail] = useState('');
  const [saveRecipient, setSaveRecipient] = useState(false);
  const [nickname, setNickname] = useState('');

  const [formError, setFormError] = useState<string | null>(null);

  const amountNumber = Number(amount);
  const amountValid = amount !== '' && Number.isFinite(amountNumber) && amountNumber > 0;

  const runQuote = useCallback(() => {
    if (!corridor || !amountValid) return;
    setFormError(null);
    quote.mutate(
      { corridorId: corridor.id, sendAmount: amount },
      {
        onSuccess: (r) => {
          setOptions(r.options);
          // Pre-select the option that delivers the most, which is the one the
          // comparison badges as best value.
          const best = r.options
            .filter((o) => o.available)
            .reduce<QuoteOption | null>(
              (a, o) => (a === null || Number(o.receiveAmount) > Number(a.receiveAmount) ? o : a),
              null,
            );
          setSelected(best?.quoteId ?? null);
        },
        onError: (e) => {
          setOptions(null);
          setFormError(e instanceof ApiError ? e.message : t('remit.priceFailed'));
        },
      },
    );
    // `quote` is a stable mutation object from TanStack; including it would
    // rebuild this callback on every mutation state change and restart the
    // debounce below mid-flight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [corridor, amount, amountValid]);

  /* Debounce: a held rate per keystroke is a held rate per keystroke. */
  useEffect(() => {
    if (!corridor || !amountValid) {
      setOptions(null);
      return;
    }
    const id = setTimeout(runQuote, 500);
    return () => clearTimeout(id);
  }, [corridor, amount, amountValid, runQuote]);

  const chosen = options?.find((o) => o.quoteId === selected) ?? null;
  /* A saved recipient carries its own destination; a new one has to be typed. */
  const saved = recipientId !== null;

  const ready =
    chosen !== null && recipientName.trim() !== '' && (saved || recipientDetail.trim() !== '');

  const send = () => {
    if (!chosen) return;
    setFormError(null);
    create.mutate(
      {
        quoteId: chosen.quoteId,
        recipientName: recipientName.trim(),
        // Omitted for a saved recipient: the server resolves the destination
        // from `recipientId`, and sending a blank string would look like an
        // attempt to overwrite it.
        recipientDetail: saved ? undefined : recipientDetail.trim(),
        recipientId: recipientId ?? undefined,
        /*
         * `CreateRemittanceDto` has no `bankName` — the bank belongs to the
         * recipient record, not the transfer. This used to send one, which the
         * DTO would have rejected or dropped. `saveAs` is the endpoint's own way
         * to remember a new recipient in the same call, so a first-time transfer
         * to a bank captures the details once rather than twice.
         */
        saveAs: !saved && saveRecipient ? nickname.trim() || recipientName.trim() : undefined,
      },
      {
        onSuccess: (r) => router.push(`/remit/${r.id}`),
        onError: (e) =>
          setFormError(e instanceof ApiError ? e.message : t('remit.sendFailed')),
      },
    );
  };

  const corridorRecipients = (recipients ?? []).filter(
    (r) => corridor === null || r.corridorId === corridor.id,
  );

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('remit.title')} />

      <div className="mb-5">
        <Link href="/remit/recipients">
          <Button variant="outline" size="sm">
            <Users className="h-4 w-4" aria-hidden /> {t('remit.recipients')}
          </Button>
        </Link>
      </div>

      {error && <ErrorState message={error} />}
      {isLoading && <RowSkeleton rows={3} />}

      {/* --- Corridor ---------------------------------------------------- */}
      <fieldset className="mb-5">
        <legend className="mb-2 text-sm font-semibold text-text">{t('remit.whereTo')}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {(corridors ?? []).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setCorridor(c);
                setOptions(null);
                setSelected(null);
                setRecipientId(null);
              }}
              aria-pressed={corridor?.id === c.id}
              className={cn(
                'flex items-center gap-3 rounded-lg border p-3 text-start transition-all',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                corridor?.id === c.id
                  ? 'border-primary bg-primary/5 shadow-e1'
                  : 'border-border bg-surface hover:bg-surface-2',
              )}
            >
              <Globe2 className="h-5 w-5 shrink-0 text-primary" aria-hidden />
              <span className="min-w-0">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-text">
                  {c.sendCountry}
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted rtl:rotate-180" aria-hidden />
                  {c.receiveCountry}
                </span>
                <span className="block text-xs text-muted">
                  {c.sendAsset} → {c.receiveAsset}
                </span>
              </span>
            </button>
          ))}
        </div>
      </fieldset>

      {/* --- Amount ------------------------------------------------------ */}
      {corridor && (
        <Field
          label={t('remit.amountToSend', { asset: corridor.sendAsset })}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          inputMode="decimal"
          autoFocus
        />
      )}

      {/* --- Quotes ------------------------------------------------------ */}
      {corridor && quote.isPending && (
        <p className="mt-4 text-sm text-muted">{t('remit.pricing')}</p>
      )}

      {corridor && options && (
        <div className="mt-5">
          <h2 className="mb-2 text-sm font-semibold text-text">{t('remit.howReceived')}</h2>
          <QuoteComparison
            options={options}
            sendAsset={corridor.sendAsset}
            receiveAsset={corridor.receiveAsset}
            selected={selected}
            onSelect={setSelected}
            onExpire={runQuote}
          />
        </div>
      )}

      {/* --- Recipient / confirm ----------------------------------------- */}
      {chosen && (
        <section className="mt-6 flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-e1 animate-scale-in">
          <h2 className="text-sm font-semibold text-text">{t('remit.whoReceives')}</h2>

          {corridorRecipients.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {corridorRecipients.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => {
                    /*
                     * Only the id and the display name. The service never
                     * returns a saved recipient's full destination — it is
                     * masked on read — so the transfer is sent by `recipientId`
                     * and the server resolves the account itself. Asking the
                     * user to retype an IBAN they have already saved would be
                     * both pointless and the most likely place to introduce a
                     * transposition.
                     */
                    setRecipientId(r.id);
                    setRecipientName(r.fullName);
                    setRecipientDetail('');
                    setSaveRecipient(false);
                  }}
                  aria-pressed={recipientId === r.id}
                  className={cn(
                    'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                    recipientId === r.id
                      ? 'border-primary bg-primary text-primary-fg'
                      : 'border-border bg-surface text-text hover:bg-surface-2',
                  )}
                >
                  {r.nickname}
                </button>
              ))}
            </div>
          )}

          {/*
            Editing the name does **not** clear the saved recipient. The name is
            a compliance/display field; `recipientId` is what pins the
            destination. Clearing on edit would mean that fixing a spelling
            silently demanded the full account number again — punishing the
            correction rather than the mistake.
          */}
          <Field
            label={t('remit.fullName')}
            value={recipientName}
            onChange={(e) => setRecipientName(e.target.value)}
            hint={t('remit.fullNameHint')}
            autoComplete="off"
          />

          {saved ? (
            <p className="rounded-lg bg-surface-2 px-3 py-2.5 text-sm text-muted">
              Sending to the account saved under{' '}
              <strong className="font-medium text-text">
                {corridorRecipients.find((r) => r.id === recipientId)?.nickname}
              </strong>
              {' — '}
              <Ltr className="font-mono text-xs">
                {corridorRecipients.find((r) => r.id === recipientId)?.detailMasked}
              </Ltr>
              .{' '}
              <button
                type="button"
                onClick={() => setRecipientId(null)}
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                {t('remit.differentAccount')}
              </button>
            </p>
          ) : (
            <Field
              label={
                chosen.delivery === 'wallet'
                  ? t('remit.walletNumber')
                  : chosen.delivery === 'bank'
                    ? t('remit.accountNumber')
                    : t('remit.pickupPhone')
              }
              value={recipientDetail}
              onChange={(e) => setRecipientDetail(e.target.value)}
              autoComplete="off"
            />
          )}

          {/*
            Remembering a new recipient, through the DTO's own `saveAs` rather
            than a second round trip. Offered only for a recipient we do not
            already have — and the bank name, if any, is captured on
            `/remit/recipients`, because it belongs to the payee rather than to
            this transfer.
          */}
          {!saved && (
            <div className="flex flex-col gap-2">
              <label className="flex cursor-pointer items-start gap-2 text-sm text-text">
                <input
                  type="checkbox"
                  checked={saveRecipient}
                  onChange={(e) => setSaveRecipient(e.target.checked)}
                  className="mt-0.5 size-4 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
                />
                <span>
                  {t('remit.rememberRecipient')}
                  <span className="block text-xs text-muted">
                    {t('remit.rememberHint')}
                  </span>
                </span>
              </label>

              {saveRecipient && (
                <Field
                  label={t('remit.nameIt')}
                  value={nickname}
                  onChange={(e) => setNickname(e.target.value)}
                  hint={t('remit.nameItHint')}
                  autoComplete="off"
                />
              )}
            </div>
          )}

          <dl className="rounded-lg bg-surface-2 p-3 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-muted">{t('money.youSend')}</dt>
              <dd className="font-medium tabular-nums text-text">
                {Number(chosen.sendAmount).toLocaleString()} {corridor?.sendAsset}
              </dd>
            </div>
            <div className="mt-1 flex justify-between gap-3">
              <dt className="text-muted">{t('money.theyReceive')}</dt>
              <dd className="text-base font-bold tabular-nums text-text">
                <Ltr>
                  {Number(chosen.receiveAmount).toLocaleString(undefined, {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{' '}
                  {corridor?.receiveAsset}
                </Ltr>
              </dd>
            </div>
          </dl>

          {formError && (
            <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {formError}
            </p>
          )}

          <Button block disabled={!ready || create.isPending} onClick={send}>
            {create.isPending ? t('remit.sending') : t('remit.send')}
          </Button>
        </section>
      )}
    </div>
  );
}
