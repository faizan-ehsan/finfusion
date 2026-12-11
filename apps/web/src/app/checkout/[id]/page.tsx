'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { checkoutMessage, readSdkParams, type CheckoutEventType } from '@finfusion/sdk-js/protocol';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  Ban,
  Check,
  Clock,
  CreditCard,
  FlaskConical,
  Loader2,
  ShieldCheck,
  ShieldQuestion,
  Smartphone,
  Wallet,
} from 'lucide-react';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { cardNetwork, cards as cardsApi, type Card } from '@/lib/cards';
import {
  checkout,
  checkoutErrorText,
  failureText,
  type AttemptResult,
  type CheckoutMethod,
  type CheckoutView,
  type NextAction,
  type TestOutcome,
} from '@/lib/checkout';
import { Button } from '@/components/ui/button';
import { OtpInput } from '@/components/ui/otp-input';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Amount, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { CheckoutFooter, CheckoutFrame, MerchantHeader, MethodOption, OrderSummary } from '@/components/checkout/checkout-parts';

/**
 * `/checkout/[id]` — the hosted checkout (M06, ADR-016).
 *
 * The page a merchant sends a customer to. It is public — whoever holds the link
 * can see what they are being asked to pay and to whom — and outside the
 * signed-in `(app)` layout, because a customer arriving from a shop must see the
 * shop's order before being asked to sign in.
 *
 * ## Live and test are two different pages in one
 *
 * A **live** checkout is closed-loop: the customer pays from their FinFusion
 * wallet or a FinFusion card, signed in, with their own limits, card controls and
 * 3-D Secure. A **test** checkout is a merchant testing an integration: no
 * sign-in, no money, and a choice of how the payment should end — success, a
 * decline, or a 3-D Secure challenge answered with a printed sandbox code.
 *
 * ## Nothing here decides an amount
 *
 * The amount, the currency and the methods come from the session the merchant
 * created; the page only displays them. Editing this page's DOM changes nothing
 * about what is charged.
 *
 * ## Opened by the JS SDK (P6.9)
 *
 * With `?ff_sdk=1&ff_origin=<the shop's origin>` the page is in a popup the SDK
 * opened, and tells its opener how things went — "ready", "completed" with the
 * payment id, "canceled", "expired" — by `postMessage` to that origin only
 * (`@finfusion/sdk-js/protocol`, shared with the SDK). It says nothing the
 * public session view does not already say, so the message is safe whoever
 * declared the origin; and in this mode leaving the page — paid, or cancelled —
 * closes the window rather than navigating it.
 */
export default function HostedCheckoutPage() {
  const { id } = useParams<{ id: string }>();
  const t = useT();
  const authenticated = useAuth((s) => s.authenticated);
  const hydrated = useAuth((s) => s.hydrated);
  const hydrate = useAuth((s) => s.hydrate);

  const [view, setView] = useState<CheckoutView | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [method, setMethod] = useState<CheckoutMethod | null>(null);
  const [myCards, setMyCards] = useState<Card[] | null>(null);
  const [cardId, setCardId] = useState<string | null>(null);
  const [tap, setTap] = useState(false);
  const [save, setSave] = useState(false);
  const [outcome, setOutcome] = useState<TestOutcome>('succeed');
  const [email, setEmail] = useState('');

  const [action, setAction] = useState<NextAction | null>(null);
  const [code, setCode] = useState('');
  const [stepUp, setStepUp] = useState(false);

  // Read after mount: the server render has no URL to read, and must match the first client render.
  const [sdk, setSdk] = useState<{ origin: string } | null>(null);
  const [search, setSearch] = useState('');
  useEffect(() => {
    setSdk(readSdkParams(window.location.search));
    setSearch(window.location.search);
  }, []);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  const load = useCallback(async () => {
    try {
      const v = await checkout.view(id);
      setView(v);
      setMethod((m) => m ?? v.allowedMethods[0] ?? null);
      // A reload mid-challenge picks the challenge back up from the session.
      setAction((a) => (v.status === 'requires_action' ? (a ?? v.nextAction) : null));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setError(checkoutErrorText(t, e));
    }
  }, [id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // A payment in flight is finished by the server; the page waits for it.
  useEffect(() => {
    if (view?.status !== 'processing') return;
    const timer = setTimeout(() => void load(), 2000);
    return () => clearTimeout(timer);
  }, [view, load]);

  const live = view?.mode === 'live';
  const needsCards = live && authenticated && view?.allowedMethods.includes('card');
  useEffect(() => {
    if (!needsCards || myCards !== null || !view) return;
    cardsApi
      .list()
      .then((all) => {
        const usable = all.filter((c) => c.status === 'active' && c.asset === view.asset && !c.singleUseConsumed);
        setMyCards(usable);
        setCardId((current) => current ?? usable[0]?.id ?? null);
      })
      .catch(() => setMyCards([]));
  }, [needsCards, myCards, view]);

  const minutesLeft = useMinutesLeft(view?.expiresAt);

  /** Tells the SDK's page — at the origin it declared, and only there — once per kind of news. */
  const told = useRef(new Set<CheckoutEventType>());
  const tell = useCallback(
    (type: CheckoutEventType, status: string, paymentId: string | null) => {
      const opener = typeof window === 'undefined' ? null : (window.opener as Window | null);
      if (!sdk || !opener || told.current.has(type)) return;
      told.current.add(type);
      try {
        opener.postMessage(checkoutMessage(type, id, status, paymentId), sdk.origin);
      } catch {
        // The opener navigated away or was closed: nobody left to tell.
      }
    },
    [sdk, id],
  );

  useEffect(() => {
    if (!view || !sdk) return;
    tell('ready', view.status, null);
    if (view.status === 'completed') tell('completed', view.status, view.attempt?.status === 'succeeded' ? view.attempt.id : null);
    if (view.status === 'expired' || view.status === 'canceled') tell('expired', view.status, null);
  }, [view, sdk, tell]);

  const cancelFromPopup = useCallback(() => {
    tell('canceled', view?.status ?? 'open', null);
    window.close();
  }, [tell, view]);

  const apply = useCallback(
    async (res: AttemptResult) => {
      setCode('');
      if (res.nextAction) setAction(res.nextAction);
      await load();
    },
    [load],
  );

  const fail = useCallback(
    async (e: unknown) => {
      if (e instanceof ApiError && e.code === 'step_up_required') {
        setStepUp(true);
        return;
      }
      setError(checkoutErrorText(t, e));
      await load();
    },
    [load, t],
  );

  async function pay() {
    if (!view || !method || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = live
        ? await checkout.pay(id, {
            method,
            ...(method === 'card' && cardId ? { cardId } : {}),
            ...(save ? { savePaymentMethod: true } : {}),
            ...(method === 'card' && tap ? { presentment: 'tap' as const } : {}),
          })
        : await checkout.testPay(id, {
            method,
            outcome,
            ...(save ? { savePaymentMethod: true } : {}),
            ...(email.trim() ? { email: email.trim() } : {}),
          });
      await apply(res);
    } catch (e) {
      await fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function confirmChallenge() {
    if (!action || busy || code.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      if (action.test) {
        await apply(await checkout.testConfirm(id, { code }));
      } else {
        await cardNetwork.verifyThreeDs(action.challengeId, code);
        await apply(await checkout.confirm(id));
      }
    } catch (e) {
      await fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function denyChallenge() {
    if (!action || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (action.test) await checkout.testConfirm(id, { decision: 'deny' });
      else {
        await cardNetwork.denyThreeDs(action.challengeId);
        await checkout.confirm(id);
      }
    } catch (e) {
      // The decline is the expected answer here; anything else is shown.
      if (!(e instanceof ApiError && e.code === 'declined')) setError(checkoutErrorText(t, e));
    } finally {
      setAction(null);
      setBusy(false);
      await load();
    }
  }

  async function resendCode() {
    if (!action?.authorizationId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await cardNetwork.reissueChallenge(action.authorizationId);
      setAction({ ...action, challengeId: r.challengeId ?? action.challengeId, demoCode: r.demoCode, expiresAt: r.expiresAt ?? null });
      setCode('');
    } catch (e) {
      setError(checkoutErrorText(t, e));
    } finally {
      setBusy(false);
    }
  }

  // Signing in from the SDK's popup comes back to the popup, still able to report to the shop.
  const loginHref = `/login?next=${encodeURIComponent(`/checkout/${id}${search}`)}`;

  // --- Terminal and empty states ---------------------------------------------------------------

  if (missing) {
    return (
      <CheckoutFrame>
        <StateCard icon={<ShieldQuestion className="h-10 w-10 text-muted" aria-hidden />} title={t('checkout.notFoundTitle')} body={t('checkout.notFoundBody')} />
      </CheckoutFrame>
    );
  }
  if (!view) {
    return (
      <CheckoutFrame>
        <div className="mx-auto mt-6 max-w-md">{error ? <ErrorState message={error} onRetry={() => void load()} /> : <RowSkeleton rows={5} />}</div>
      </CheckoutFrame>
    );
  }

  const name = view.merchant.name;

  if (view.status === 'completed') {
    return (
      <CheckoutFrame brand={view.merchant}>
        <motion.div
          initial={{ opacity: 0, scale: 0.97 }}
          animate={{ opacity: 1, scale: 1 }}
          className="mx-auto mt-6 max-w-md rounded-2xl border border-border bg-surface p-8 text-center shadow-e2"
          role="status"
        >
          <div className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-success/12">
            <Check className="h-8 w-8 text-success" aria-hidden />
          </div>
          <h1 className="mt-4 font-display text-2xl font-bold">{t('checkout.paidTitle')}</h1>
          <p className="mt-1 text-muted">{t('checkout.paidBody', { amount: view.amount, asset: view.asset, name })}</p>
          {view.mode === 'live' && <p className="mt-3 text-xs text-muted">{t('checkout.paidNote')}</p>}
          {sdk ? (
            <>
              <p className="mt-4 text-sm text-muted" role="status">
                {t('checkout.sdkReturning', { name })}
              </p>
              <Button className="mt-4" block size="lg" variant="secondary" onClick={() => window.close()}>
                {t('checkout.sdkClose')}
              </Button>
            </>
          ) : (
            view.successUrl && (
              <Button className="mt-6" block size="lg" onClick={() => window.location.assign(view.successUrl!)}>
                {t('checkout.returnTo', { name })}
              </Button>
            )
          )}
        </motion.div>
        <CheckoutFooter brand={view.merchant} />
      </CheckoutFrame>
    );
  }

  if (view.status === 'expired' || view.status === 'canceled') {
    return (
      <CheckoutFrame brand={view.merchant}>
        <StateCard
          icon={view.status === 'expired' ? <Clock className="h-10 w-10 text-muted" aria-hidden /> : <Ban className="h-10 w-10 text-muted" aria-hidden />}
          title={view.status === 'expired' ? t('checkout.expiredTitle') : t('checkout.canceledTitle')}
          body={t('checkout.expiredBody', { name })}
        />
        <CheckoutFooter brand={view.merchant} />
      </CheckoutFrame>
    );
  }

  // --- Open, processing, or waiting on 3-D Secure -------------------------------------------------

  const challenge = view.status === 'requires_action' ? (action ?? view.nextAction) : null;
  const signInNeeded = live && hydrated && !authenticated;
  const cardsUsable = (myCards ?? []).length > 0;
  const canPay = Boolean(method) && (method !== 'card' || !live || Boolean(cardId));

  return (
    <CheckoutFrame brand={view.merchant}>
      {!live && (
        <div role="note" className="mb-5 flex items-start gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
          <FlaskConical className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <div>
            <p className="font-semibold">{t('checkout.testMode')}</p>
            <p className="text-muted">{t('checkout.testModeBody')}</p>
          </div>
        </div>
      )}

      <div className="grid gap-6 md:grid-cols-[1fr_minmax(0,26rem)] md:items-start">
        <div className="space-y-5">
          <MerchantHeader brand={view.merchant} title={t('checkout.title')} />
          {view.merchant.customMessage && (
            <p className="text-sm text-muted">
              <bdi>{view.merchant.customMessage}</bdi>
            </p>
          )}
          <OrderSummary items={view.lineItems} amount={view.amount} asset={view.asset} description={view.description} reference={view.orderReference} />
        </div>

        <section aria-labelledby="pay-heading" className="rounded-2xl border border-border bg-surface p-5 shadow-e2">
          <div className="flex items-center justify-between gap-3">
            <h2 id="pay-heading" className="font-display text-lg font-bold">
              {challenge ? t('checkout.threeDsTitle') : t('checkout.payWith')}
            </h2>
            {minutesLeft !== null && view.status === 'open' && (
              <span className="inline-flex items-center gap-1 text-xs text-muted">
                <Clock className="h-3.5 w-3.5" aria-hidden />
                {t('checkout.expiresIn', { minutes: minutesLeft })}
              </span>
            )}
          </div>

          <div aria-live="polite" className="mt-4 space-y-4">
            {error && <ErrorState message={error} />}
            {!error && view.status === 'open' && view.lastError && (
              <ErrorState message={t('checkout.lastError', { message: failureText(t, view.lastError.code, view.lastError.message) })} />
            )}

            {view.status === 'processing' && (
              <div className="flex items-center gap-3 rounded-xl bg-surface-2 p-4" role="status">
                <Loader2 className="h-5 w-5 animate-spin text-primary" aria-hidden />
                <div>
                  <p className="text-sm font-semibold">{t('checkout.processing')}</p>
                  <p className="text-xs text-muted">{t('checkout.processingBody')}</p>
                </div>
              </div>
            )}

            {challenge && (
              <div className="space-y-4">
                <p className="text-sm text-muted">{challenge.test ? t('checkout.threeDsTestBody', { code: challenge.demoCode ?? '424242' }) : t('checkout.threeDsBody')}</p>
                {!challenge.test && challenge.demoCode && (
                  <p className="rounded-lg bg-surface-2 px-3 py-2 text-center text-sm">
                    {t('checkout.threeDsSandbox', { code: '' })}
                    <bdi dir="ltr" className="font-mono font-semibold tracking-widest">
                      {challenge.demoCode}
                    </bdi>
                  </p>
                )}
                <div>
                  <p id="three-ds-code" className="mb-2 text-sm font-medium">
                    {t('checkout.threeDsCode')}
                  </p>
                  <div aria-labelledby="three-ds-code" role="group">
                    <OtpInput value={code} onChange={setCode} />
                  </div>
                </div>
                <Button block size="lg" loading={busy} disabled={code.length !== 6} onClick={() => void confirmChallenge()}>
                  <ShieldCheck className="h-4 w-4" aria-hidden /> {t('checkout.threeDsConfirm')}
                </Button>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void denyChallenge()}>
                    {t('checkout.threeDsDeny')}
                  </Button>
                  {!challenge.test && challenge.authorizationId && (
                    <Button variant="link" size="sm" disabled={busy} onClick={() => void resendCode()}>
                      {t('checkout.threeDsResend')}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {view.status === 'open' && signInNeeded && (
              <div className="space-y-3 text-center">
                <p className="text-sm text-muted">{t('checkout.signInBody')}</p>
                <Link href={loginHref} className="block">
                  <Button block size="lg">
                    {t('checkout.signInToPay')}
                  </Button>
                </Link>
                <Link href="/signup" className="text-sm font-semibold text-primary underline-offset-4 hover:underline">
                  {t('checkout.createAccount')}
                </Link>
              </div>
            )}

            {view.status === 'open' && !signInNeeded && (live ? hydrated : true) && (
              <div className="space-y-4">
                <fieldset className="space-y-2">
                  <legend className="sr-only">{t('checkout.payWith')}</legend>
                  {view.allowedMethods.includes('wallet') && (
                    <MethodOption
                      checked={method === 'wallet'}
                      onSelect={() => setMethod('wallet')}
                      icon={<Wallet className="h-5 w-5" aria-hidden />}
                      title={t('checkout.methodWallet')}
                      body={t('checkout.methodWalletBody', { asset: view.asset })}
                    />
                  )}
                  {view.allowedMethods.includes('card') && (
                    <MethodOption
                      checked={method === 'card'}
                      onSelect={() => setMethod('card')}
                      icon={<CreditCard className="h-5 w-5" aria-hidden />}
                      title={t('checkout.methodCard')}
                      body={t('checkout.methodCardBody')}
                    />
                  )}
                </fieldset>

                {live && method === 'card' && (
                  <div>
                    {myCards === null ? (
                      <RowSkeleton rows={2} />
                    ) : cardsUsable ? (
                      <fieldset className="space-y-2">
                        <legend className="mb-2 text-sm font-medium">{t('checkout.chooseCard')}</legend>
                        {myCards.map((c) => (
                          <label
                            key={c.id}
                            className={cn(
                              'flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm transition-colors',
                              cardId === c.id ? 'border-primary bg-primary/5' : 'border-border hover:bg-surface-2',
                            )}
                          >
                            <span className="flex items-center gap-3">
                              <input type="radio" name="card" className="accent-[var(--color-primary)]" checked={cardId === c.id} onChange={() => setCardId(c.id)} />
                              <span className="font-medium">{c.label ?? c.scheme.toUpperCase()}</span>
                            </span>
                            <bdi dir="ltr" className="font-mono text-muted">
                              •••• {c.last4}
                            </bdi>
                          </label>
                        ))}
                      </fieldset>
                    ) : (
                      <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-sm text-muted">
                        {t('checkout.noCards', { asset: view.asset })}
                      </p>
                    )}
                    {view.source === 'pos' && cardsUsable && (
                      <label className="mt-3 flex cursor-pointer items-start gap-3 text-sm">
                        <input type="checkbox" className="mt-1 accent-[var(--color-primary)]" checked={tap} onChange={(e) => setTap(e.target.checked)} />
                        <span>
                          <span className="inline-flex items-center gap-1 font-medium">
                            <Smartphone className="h-4 w-4" aria-hidden /> {t('checkout.tap')}
                          </span>
                          <span className="block text-xs text-muted">{t('checkout.tapBody')}</span>
                        </span>
                      </label>
                    )}
                  </div>
                )}

                {!live && view.testOutcomes && (
                  <fieldset>
                    <legend className="mb-2 text-sm font-medium">{t('checkout.testModeBody')}</legend>
                    <div className="grid grid-cols-3 gap-2">
                      {view.testOutcomes
                        .filter((o) => o !== 'three_ds' || method === 'card')
                        .map((o) => (
                          <button
                            key={o}
                            type="button"
                            aria-pressed={outcome === o}
                            onClick={() => setOutcome(o)}
                            className={cn(
                              'rounded-lg border px-2 py-2 text-xs font-semibold transition-colors',
                              outcome === o ? 'border-primary bg-primary/10 text-primary' : 'border-border hover:bg-surface-2',
                            )}
                          >
                            {o === 'succeed' ? t('checkout.outcomeSucceed') : o === 'decline' ? t('checkout.outcomeDecline') : t('checkout.outcomeThreeDs')}
                          </button>
                        ))}
                    </div>
                  </fieldset>
                )}

                {!live && view.collectEmail && (
                  <div>
                    <label htmlFor="test-email" className="mb-1.5 block text-sm font-medium">
                      {t('checkout.testEmail')}
                    </label>
                    <input
                      id="test-email"
                      type="email"
                      value={email}
                      maxLength={254}
                      onChange={(e) => setEmail(e.target.value)}
                      className="h-11 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                    />
                  </div>
                )}

                {view.savePaymentMethod ? (
                  <p className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-muted">{t('checkout.saveRequired', { name })}</p>
                ) : (
                  <label className="flex cursor-pointer items-start gap-3 text-sm">
                    <input type="checkbox" className="mt-1 accent-[var(--color-primary)]" checked={save} onChange={(e) => setSave(e.target.checked)} />
                    <span>
                      <span className="font-medium">{t('checkout.saveMethod', { name })}</span>
                      <span className="block text-xs text-muted">{t('checkout.saveMethodBody')}</span>
                    </span>
                  </label>
                )}

                <Button
                  block
                  size="lg"
                  variant="gradient"
                  loading={busy}
                  disabled={!canPay || (live && method === 'card' && !cardsUsable)}
                  onClick={() => void pay()}
                >
                  {t('checkout.payButton', { amount: view.amount, asset: view.asset })}
                </Button>
              </div>
            )}

            {view.status === 'open' && sdk && (
              <button type="button" onClick={cancelFromPopup} className="block w-full text-center text-sm text-muted underline-offset-4 hover:underline">
                {t('checkout.cancel', { name })}
              </button>
            )}
            {view.status === 'open' && !sdk && view.cancelUrl && (
              <a href={view.cancelUrl} className="block text-center text-sm text-muted underline-offset-4 hover:underline">
                {t('checkout.cancel', { name })}
              </a>
            )}
          </div>

          <div className="mt-5 border-t border-border pt-4 text-center">
            <Amount value={view.amount} asset={view.asset} size="md" className="text-muted" />
          </div>
        </section>
      </div>

      <CheckoutFooter brand={view.merchant} />

      {stepUp && (
        <StepUpDialog
          reason={t('checkout.stepUpReason', { name })}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void pay();
          }}
        />
      )}
    </CheckoutFrame>
  );
}

function StateCard({ icon, title, body }: { icon: React.ReactNode; title: string; body: string }) {
  return (
    <div className="mx-auto mt-6 max-w-md rounded-2xl border border-border bg-surface p-8 text-center shadow-e1" role="status">
      <div className="mx-auto w-fit">{icon}</div>
      <h1 className="mt-4 font-display text-xl font-bold">{title}</h1>
      <p className="mx-auto mt-2 max-w-xs text-sm text-muted">{body}</p>
    </div>
  );
}

/** Whole minutes until `iso`, refreshed every 30 seconds; null when unknown. */
function useMinutesLeft(iso: string | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!iso) return null;
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000));
}
