'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  Clock,
  CreditCard,
  FlaskConical,
  Gift,
  Repeat,
  ShieldQuestion,
  Wallet,
  XCircle,
} from 'lucide-react';
import { useT } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { useDirection } from '@/lib/direction';
import { cn } from '@/lib/cn';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { cards as cardsApi, type Card } from '@/lib/cards';
import {
  checkout,
  checkoutErrorText,
  everyText,
  failureText,
  type CheckoutMethod,
  type MySubscription,
  type PublicSubscription,
} from '@/lib/checkout';
import { Button } from '@/components/ui/button';
import { SubscriptionStatusPill } from '@/components/customer/parts';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Amount, ErrorState, RowSkeleton } from '@/components/pay/shared';
import {
  CheckoutFooter,
  CheckoutFrame,
  MerchantHeader,
  MethodOption,
} from '@/components/checkout/checkout-parts';

/**
 * `/subscribe/[token]` — a subscription as its customer sees it (M06, P6.6).
 *
 * The link a business sends to start a subscription, and the page a customer
 * comes back to: it states the offer and its terms in full before anything is
 * agreed — the price, how often, the trial, when the first charge falls, how to
 * cancel — and then does the one thing the subscription needs:
 *
 * - **start a free trial** — keep a method on file, nothing charged today
 *   (signed in and stepped up in live mode; a chosen outcome in test mode);
 * - **subscribe** — hand over to the hosted checkout for the first period;
 * - **pay what is overdue** — the same, for a past-due period.
 *
 * Signed in as the subscriber, it is also where they cancel, change their
 * mind, or give the subscription another way to pay.
 *
 * Public: the token is the credential, as for an invoice.
 */
export default function HostedSubscriptionPage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const t = useT();
  const { locale } = useDirection();
  const authenticated = useAuth((s) => s.authenticated);
  const hydrated = useAuth((s) => s.hydrated);
  const hydrate = useAuth((s) => s.hydrate);
  const f = useFmt();

  const [sub, setSub] = useState<PublicSubscription | null>(null);
  const [mine, setMine] = useState<MySubscription | null>(null);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [method, setMethod] = useState<CheckoutMethod>('wallet');
  const [myCards, setMyCards] = useState<Card[] | null>(null);
  const [cardId, setCardId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<'succeed' | 'decline'>('succeed');
  const [changing, setChanging] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [stepUp, setStepUp] = useState<null | { reason: string }>(null);
  const retry = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const view = await checkout.subscription(token);
      setSub(view);
      setMethod((m) =>
        view.allowedMethods.includes(m) ? m : (view.allowedMethods[0] ?? 'wallet'),
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setLoadError(checkoutErrorText(t, e));
    }
  }, [token, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const live = sub?.mode === 'live';

  // Is the signed-in user its subscriber? Only they may manage it — a 404 says no.
  useEffect(() => {
    if (!sub || !live || !authenticated || !sub.subscriberLinked) {
      setMine(null);
      return;
    }
    checkout
      .mySubscription(sub.id)
      .then(setMine)
      .catch(() => setMine(null));
  }, [sub, live, authenticated]);

  const needsCards = Boolean(live && authenticated && sub?.allowedMethods.includes('card'));
  useEffect(() => {
    if (!needsCards || myCards !== null || !sub) return;
    cardsApi
      .list()
      .then((all) => {
        // A single-use card cannot be kept for renewals, so it is not offered.
        const usable = all.filter(
          (c) => c.status === 'active' && c.asset === sub.asset && c.type !== 'disposable',
        );
        setMyCards(usable);
        setCardId((current) => current ?? usable[0]?.id ?? null);
      })
      .catch(() => setMyCards([]));
  }, [needsCards, myCards, sub]);

  const when = useMemo(() => {
    const tag = locale === 'ur' ? 'ur-PK' : 'en-GB';
    const date = new Intl.DateTimeFormat(tag, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      numberingSystem: 'latn',
    });
    const withTime = new Intl.DateTimeFormat(tag, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      numberingSystem: 'latn',
    });
    // A date close at hand carries its time: on the sandbox clock a month is half an hour.
    return (iso: string | null | undefined) => {
      if (!iso) return '—';
      const d = new Date(iso);
      return Math.abs(d.getTime() - Date.now()) < 36 * 3_600_000
        ? withTime.format(d)
        : date.format(d);
    };
  }, [locale]);

  /** Runs an action; a step-up refusal opens the dialog and runs it again once confirmed. */
  async function run(action: () => Promise<void>, stepUpReason: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'step_up_required') {
        retry.current = action;
        setStepUp({ reason: stepUpReason });
      } else {
        setError(checkoutErrorText(t, e));
      }
    } finally {
      setBusy(false);
    }
  }

  const name = sub?.merchant.name ?? '';

  const startTrial = () =>
    run(
      async () => {
        if (live)
          await checkout.startTrial(token, {
            method,
            ...(method === 'card' && cardId ? { cardId } : {}),
          });
        else await checkout.testStartTrial(token, { method, outcome });
        await load();
      },
      t('subscribe.stepUpReason', { name }),
    );

  const openCheckout = () =>
    run(async () => {
      const session = await checkout.subscriptionCheckout(token);
      router.push(`/checkout/${session.id}`);
    }, '');

  const updateMethod = () =>
    run(
      async () => {
        if (!mine) return;
        setMine(
          await checkout.updateSubscriptionMethod(mine.id, {
            method,
            ...(method === 'card' && cardId ? { cardId } : {}),
          }),
        );
        setChanging(false);
        setNotice(t('subscribe.methodUpdated'));
        await load();
      },
      t('subscribe.stepUpMethodReason', { name }),
    );

  const cancel = () =>
    run(async () => {
      if (!mine) return;
      setMine(await checkout.cancelMySubscription(mine.id, {}));
      setConfirmCancel(false);
      await load();
    }, '');

  const resume = () =>
    run(async () => {
      if (!mine) return;
      setMine(await checkout.resumeMySubscription(mine.id));
      await load();
    }, '');

  // --- Terminal and empty states ---------------------------------------------------------

  if (missing) {
    return (
      <CheckoutFrame>
        <StateCard
          icon={<ShieldQuestion className="h-10 w-10 text-muted" aria-hidden />}
          title={t('subscribe.notFoundTitle')}
          body={t('subscribe.notFoundBody')}
        />
      </CheckoutFrame>
    );
  }
  if (!sub) {
    return (
      <CheckoutFrame>
        <div className="mx-auto mt-6 max-w-3xl">
          {loadError ? (
            <ErrorState message={loadError} onRetry={() => void load()} />
          ) : (
            <RowSkeleton rows={6} />
          )}
        </div>
      </CheckoutFrame>
    );
  }
  if (sub.status === 'canceled' || sub.status === 'incomplete_expired') {
    const expired = sub.status === 'incomplete_expired';
    return (
      <CheckoutFrame brand={sub.merchant}>
        <StateCard
          icon={
            expired ? (
              <Clock className="h-10 w-10 text-muted" aria-hidden />
            ) : (
              <XCircle className="h-10 w-10 text-muted" aria-hidden />
            )
          }
          title={expired ? t('subscribe.expiredTitle') : t('subscribe.endedTitle')}
          detail={
            // Which subscription this was — the page is reached from a list of them,
            // and "this subscription has ended" alone does not say which one.
            <>
              <p className="font-semibold">
                <bdi>{sub.plan.name}</bdi>
              </p>
              <p className="text-muted">
                <Amount value={sub.amount} asset={sub.asset} size="sm" /> {everyText(t, sub.plan.interval, sub.plan.intervalCount)}
              </p>
              {!expired && sub.endedAt && <p className="text-muted">{t('c.subs.endedOn', { date: f.date(sub.endedAt) })}</p>}
            </>
          }
          body={
            expired
              ? t('subscribe.expiredBody', { name })
              : sub.endedReason === 'dunning'
                ? t('subscribe.endedUnpaid')
                : t('subscribe.endedBody', { name })
          }
        />
        <CheckoutFooter brand={sub.merchant} />
      </CheckoutFrame>
    );
  }

  const every = everyText(t, sub.plan.interval, sub.plan.intervalCount);
  const signInNeeded = live && hydrated && !authenticated;
  const loginHref = `/login?next=${encodeURIComponent(`/subscribe/${token}`)}`;
  const cardsUsable = (myCards ?? []).length > 0;
  const methodReady = method !== 'card' || !live || Boolean(cardId);
  const running = sub.status === 'trialing' || sub.status === 'active' || sub.status === 'past_due';
  // A live subscriber who is not signed in is offered sign-in to manage it.
  const signInToManage = running && live && hydrated && !authenticated;
  // The side panel only when there is something to do in it.
  const panel = Boolean(sub.action) || (running && Boolean(mine)) || signInToManage;

  const methodPicker = (
    <div className="space-y-3">
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">{t('subscribe.chargeWith')}</legend>
        {sub.allowedMethods.includes('wallet') && (
          <MethodOption
            name="sub-method"
            checked={method === 'wallet'}
            onSelect={() => setMethod('wallet')}
            icon={<Wallet className="h-5 w-5" aria-hidden />}
            title={t('checkout.methodWallet')}
            body={t('checkout.methodWalletBody', { asset: sub.asset })}
          />
        )}
        {sub.allowedMethods.includes('card') && (
          <MethodOption
            name="sub-method"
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
                    'flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm transition-colors focus-within:ring-2 focus-within:ring-primary/40',
                    cardId === c.id
                      ? 'border-primary bg-primary/5'
                      : 'border-border hover:bg-surface-2',
                  )}
                >
                  <span className="flex items-center gap-3">
                    <input
                      type="radio"
                      name="sub-card"
                      className="accent-[var(--color-primary)]"
                      checked={cardId === c.id}
                      onChange={() => setCardId(c.id)}
                    />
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
              {t('checkout.noCards', { asset: sub.asset })}
            </p>
          )}
        </div>
      )}
      {!live && (
        <fieldset>
          <legend className="mb-2 text-sm font-medium">{t('subscribe.testOutcome')}</legend>
          <div className="grid grid-cols-2 gap-2">
            {(['succeed', 'decline'] as const).map((o) => (
              <button
                key={o}
                type="button"
                aria-pressed={outcome === o}
                onClick={() => setOutcome(o)}
                className={cn(
                  'rounded-lg border px-2 py-2 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                  outcome === o
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border hover:bg-surface-2',
                )}
              >
                {o === 'succeed' ? t('checkout.outcomeSucceed') : t('checkout.outcomeDecline')}
              </button>
            ))}
          </div>
        </fieldset>
      )}
    </div>
  );

  return (
    <CheckoutFrame brand={sub.merchant}>
      {!live && (
        <div
          role="note"
          className="mb-5 flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm font-semibold"
        >
          <FlaskConical className="h-4 w-4 shrink-0 text-warning" aria-hidden />
          {t('subscribe.testMode')}
        </div>
      )}

      {(sub.status === 'trialing' || sub.status === 'active') && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          role="status"
          className="mb-5 flex items-start gap-3 rounded-2xl border border-success/30 bg-success/10 p-4"
        >
          <Check className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
          <div>
            <p className="font-semibold">
              {sub.status === 'trialing'
                ? t('subscribe.trialStartedTitle')
                : t('subscribe.activeTitle')}
            </p>
            {sub.cancelAtPeriodEnd && (
              <p className="text-sm text-muted">
                {t('subscribe.endsOn', {
                  date: when(sub.status === 'trialing' ? sub.trialEnd : sub.currentPeriodEnd),
                })}
              </p>
            )}
          </div>
        </motion.div>
      )}

      {sub.status === 'past_due' && sub.dunning && (
        <div
          role="alert"
          className="mb-5 flex items-start gap-3 rounded-2xl border border-danger/30 bg-danger/10 p-4"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-danger" aria-hidden />
          <div>
            <p className="font-semibold">{t('subscribe.pastDueTitle')}</p>
            <p className="text-sm">
              {sub.dunning.nextRetryAt
                ? t('subscribe.pastDueBody', {
                    amount: sub.dunning.amountDue,
                    asset: sub.asset,
                    date: when(sub.dunning.nextRetryAt),
                  })
                : t('subscribe.pastDueLast', { amount: sub.dunning.amountDue, asset: sub.asset })}
            </p>
            {sub.dunning.lastFailure && (
              <p className="mt-1 text-xs text-muted">
                {failureText(t, sub.dunning.lastFailure.code, sub.dunning.lastFailure.message)}
              </p>
            )}
          </div>
        </div>
      )}

      <div
        className={cn(
          'grid gap-6',
          panel ? 'md:grid-cols-[1fr_minmax(0,24rem)] md:items-start' : 'mx-auto max-w-2xl',
        )}
      >
        {/* --- The offer -------------------------------------------------------------------- */}
        <article className="space-y-5">
          <MerchantHeader brand={sub.merchant} title={t('subscribe.title')} />

          <section
            aria-labelledby="plan-heading"
            className="rounded-2xl border border-border bg-surface p-5 shadow-e1"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 id="plan-heading" className="font-display text-xl font-bold">
                  <bdi>{sub.plan.name}</bdi>
                </h2>
                {sub.plan.description && (
                  <p className="mt-1 text-sm text-muted">
                    <bdi>{sub.plan.description}</bdi>
                  </p>
                )}
              </div>
              <SubscriptionStatusPill status={sub.status} />
            </div>

            <div className="mt-5 flex flex-wrap items-end gap-x-3 gap-y-1">
              <Amount value={sub.amount} asset={sub.asset} size="hero" />
              <span className="pb-1.5 text-sm font-medium text-muted">{every}</span>
            </div>
            {sub.quantity > 1 && (
              <p className="mt-1 text-xs text-muted">
                {t('subscribe.quantity', { quantity: sub.quantity })}
              </p>
            )}

            {sub.trialDays > 0 && (sub.status === 'incomplete' || sub.status === 'trialing') && (
              <p className="mt-4 inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
                <Gift className="h-3.5 w-3.5" aria-hidden />
                {t('subscribe.trialBadge', { days: sub.trialDays })}
              </p>
            )}

            {running && (
              <dl className="mt-5 grid gap-3 border-t border-border pt-4 text-sm sm:grid-cols-2">
                {sub.status === 'trialing' && (
                  <Fact
                    icon={<CalendarClock className="h-4 w-4" aria-hidden />}
                    label={t('subscribe.trialEnds')}
                    value={when(sub.trialEnd)}
                  />
                )}
                {(sub.status === 'active' || sub.status === 'past_due') && (
                  <Fact
                    icon={<CalendarClock className="h-4 w-4" aria-hidden />}
                    label={t('subscribe.paidUntil')}
                    value={when(sub.currentPeriodEnd)}
                  />
                )}
                {sub.upcoming && !sub.cancelAtPeriodEnd && (
                  <Fact
                    icon={<Repeat className="h-4 w-4" aria-hidden />}
                    label={sub.upcoming.retry ? t('subscribe.nextTry') : t('subscribe.nextCharge')}
                    value={t('subscribe.nextChargeValue', {
                      amount: sub.upcoming.amount,
                      asset: sub.asset,
                      date: when(sub.upcoming.at),
                    })}
                  />
                )}
              </dl>
            )}

            {sub.status === 'incomplete' && (
              <p className="mt-4 rounded-xl bg-surface-2 p-3 text-sm leading-relaxed">
                {sub.trialDays > 0
                  ? t('subscribe.termsTrial', {
                      days: sub.trialDays,
                      amount: sub.amount,
                      asset: sub.asset,
                      every,
                    })
                  : t('subscribe.termsPaid', { amount: sub.amount, asset: sub.asset, every })}
              </p>
            )}
          </section>
        </article>

        {/* --- The one thing to do ---------------------------------------------------------------- */}
        {panel && (
          <aside className="md:sticky md:top-20">
            <section
              aria-labelledby="action-heading"
              className="space-y-4 rounded-2xl border border-border bg-surface p-5 shadow-e2"
            >
              <h2 id="action-heading" className="font-display text-lg font-bold">
                {sub.action === 'start_trial'
                  ? t('subscribe.startTrial')
                  : sub.action === 'pay'
                    ? t('subscribe.payTitle')
                    : running
                      ? t('subscribe.manage')
                      : t('subscribe.title')}
              </h2>

              <div aria-live="polite" className="space-y-3">
                {error && <ErrorState message={error} />}
                {notice && (
                  <p
                    role="status"
                    className="rounded-lg bg-success/10 px-3 py-2 text-sm text-success"
                  >
                    {notice}
                  </p>
                )}
              </div>

              {sub.action === 'start_trial' &&
                (signInNeeded ? (
                  <SignIn
                    href={loginHref}
                    body={t('subscribe.signInBody')}
                    label={t('subscribe.signIn')}
                  />
                ) : (
                  (!live || hydrated) && (
                    <>
                      <p className="flex items-center gap-2 text-sm font-semibold text-success">
                        <Check className="h-4 w-4" aria-hidden /> {t('subscribe.nothingToday')}
                      </p>
                      {methodPicker}
                      <Button
                        block
                        size="lg"
                        variant="gradient"
                        loading={busy}
                        disabled={!methodReady}
                        onClick={() => void startTrial()}
                      >
                        {t('subscribe.startTrial')}
                        <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                      </Button>
                    </>
                  )
                ))}

              {sub.action === 'subscribe' && (
                <>
                  <Button
                    block
                    size="lg"
                    variant="gradient"
                    loading={busy}
                    onClick={() => void openCheckout()}
                  >
                    {t('subscribe.subscribeButton', { amount: sub.amount, asset: sub.asset })}
                    <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                  </Button>
                  <p className="text-center text-xs text-muted">{t('subscribe.payNote')}</p>
                </>
              )}

              {sub.action === 'pay' && sub.dunning && (
                <>
                  <Button
                    block
                    size="lg"
                    variant="gradient"
                    loading={busy}
                    onClick={() => void openCheckout()}
                  >
                    {t('subscribe.payNow', { amount: sub.dunning.amountDue, asset: sub.asset })}
                    <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                  </Button>
                  <p className="text-center text-xs text-muted">{t('subscribe.payNote')}</p>
                </>
              )}

              {running && mine && (
                <div className="space-y-3 border-t border-border pt-4">
                  {changing ? (
                    <>
                      {methodPicker}
                      <div className="flex gap-2">
                        <Button
                          block
                          variant="outline"
                          disabled={busy}
                          onClick={() => setChanging(false)}
                        >
                          {t('subscribe.keep')}
                        </Button>
                        <Button
                          block
                          loading={busy}
                          disabled={!methodReady}
                          onClick={() => void updateMethod()}
                        >
                          {t('subscribe.saveMethod')}
                        </Button>
                      </div>
                    </>
                  ) : (
                    <Button
                      block
                      variant="outline"
                      disabled={busy}
                      onClick={() => setChanging(true)}
                    >
                      <CreditCard className="h-4 w-4" aria-hidden /> {t('subscribe.useAnother')}
                    </Button>
                  )}

                  {sub.status !== 'past_due' &&
                    (sub.cancelAtPeriodEnd ? (
                      <Button block variant="outline" loading={busy} onClick={() => void resume()}>
                        {t('subscribe.resume')}
                      </Button>
                    ) : confirmCancel ? (
                      <div
                        role="alertdialog"
                        aria-labelledby="cancel-q"
                        className="space-y-3 rounded-xl border border-border bg-surface-2 p-3"
                      >
                        <p id="cancel-q" className="text-sm">
                          {sub.status === 'trialing'
                            ? t('subscribe.cancelConfirmTrial', { date: when(sub.trialEnd) })
                            : t('subscribe.cancelConfirm', { date: when(sub.currentPeriodEnd) })}
                        </p>
                        <div className="flex gap-2">
                          <Button
                            block
                            variant="outline"
                            disabled={busy}
                            onClick={() => setConfirmCancel(false)}
                          >
                            {t('subscribe.keep')}
                          </Button>
                          <Button
                            block
                            variant="destructive"
                            loading={busy}
                            onClick={() => void cancel()}
                          >
                            {t('subscribe.cancelYes')}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <Button
                        block
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setConfirmCancel(true)}
                      >
                        {t('subscribe.cancel')}
                      </Button>
                    ))}
                </div>
              )}

              {signInToManage && !sub.action && (
                <SignIn
                  href={loginHref}
                  body={t('subscribe.manageSignIn')}
                  label={t('subscribe.signIn')}
                />
              )}
            </section>
          </aside>
        )}
      </div>

      <CheckoutFooter brand={sub.merchant} />

      {stepUp && (
        <StepUpDialog
          reason={stepUp.reason}
          onCancel={() => {
            setStepUp(null);
            retry.current = null;
          }}
          onVerified={() => {
            setStepUp(null);
            const again = retry.current;
            retry.current = null;
            if (again) void run(again, '');
          }}
        />
      )}
    </CheckoutFrame>
  );
}

function Fact({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-start gap-2.5">
      <span className="mt-0.5 text-muted">{icon}</span>
      <div className="min-w-0">
        <dt className="text-xs font-medium text-muted">{label}</dt>
        <dd className="mt-0.5 font-medium">{value}</dd>
      </div>
    </div>
  );
}

function SignIn({ href, body, label }: { href: string; body: string; label: string }) {
  return (
    <div className="space-y-3 text-center">
      <p className="text-sm text-muted">{body}</p>
      <Link href={href} className="block">
        <Button block size="lg">
          {label}
        </Button>
      </Link>
    </div>
  );
}

function StateCard({
  icon,
  title,
  body,
  detail,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  detail?: React.ReactNode;
}) {
  return (
    <div
      className="mx-auto mt-6 max-w-md rounded-2xl border border-border bg-surface p-8 text-center shadow-e1"
      role="status"
    >
      <div className="mx-auto w-fit">{icon}</div>
      <h1 className="mt-4 font-display text-xl font-bold">{title}</h1>
      {detail && (
        <div className="mx-auto mt-3 max-w-xs space-y-0.5 rounded-xl bg-surface-2 px-4 py-3 text-sm" data-testid="ended-subscription">
          {detail}
        </div>
      )}
      <p className="mx-auto mt-2 max-w-xs text-sm text-muted">{body}</p>
    </div>
  );
}
