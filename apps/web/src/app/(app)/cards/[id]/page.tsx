'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ChevronRight, Settings2, Smartphone, Snowflake, Truck } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Amount, EmptyState, ErrorState, RowSkeleton, StatusPill, formatRelative } from '@/components/pay/shared';
import { CardArt } from '@/components/cards/card-art';
import { RevealCountdown, RevealField, formatPan } from '@/components/cards/card-controls';
import { DeliveryTracker } from '@/components/cards/three-ds';
import { WalletSection } from '@/components/cards/wallet-section';
import { useAuthorize, useCard, useFreeze, useReveal, useSimMerchants } from '@/lib/use-cards';
import { expiryLabel, type Channel } from '@/lib/cards';
import { useT } from '@/lib/i18n';

/** How long a revealed PAN stays on screen. See `RevealField`. */
const REVEAL_SECONDS = 60;

/**
 * `/cards/[id]` — card detail (web screen 50).
 *
 * Reveal, freeze, controls, transactions, and the simulated purchase that makes
 * the whole lifecycle demonstrable without a merchant application.
 */
export default function CardDetailPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const { detail, isLoading, error, refetch } = useCard(id);
  const freeze = useFreeze(id);
  const reveal = useReveal(id);

  const [secrets, setSecrets] = useState<{ pan: string; cvv: string; expMonth: number; expYear: number } | null>(null);
  const [left, setLeft] = useState(REVEAL_SECONDS);
  const [stepUpOpen, setStepUpOpen] = useState(false);

  // The auto-hide. A revealed card number left on a screen is a card number on
  // a screen — in an office, on a shared desk, in a screen-share nobody
  // remembered was running.
  useEffect(() => {
    if (!secrets) return;
    setLeft(REVEAL_SECONDS);
    const tick = setInterval(() => setLeft((s) => s - 1), 1000);
    const hide = setTimeout(() => setSecrets(null), REVEAL_SECONDS * 1000);
    return () => {
      clearInterval(tick);
      clearTimeout(hide);
    };
  }, [secrets]);

  function doReveal() {
    reveal.mutate(undefined, {
      onSuccess: (s) => setSecrets(s),
      onError: (e) => {
        // A session that has not re-authenticated recently gets the dialog
        // rather than an error. The user asked to see their card; the answer is
        // "prove it's you", not "no".
        if (/step[_ -]?up/i.test(e.message)) setStepUpOpen(true);
      },
    });
  }

  if (isLoading) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <RowSkeleton rows={4} />
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <ErrorState message={error ?? t('p.x.cardNotFound')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const { card, transactions, physicalOrder, walletTokens } = detail;
  const frozen = card.status === 'frozen';

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={card.label ?? t('cards.detailTitle')} back="/cards" />

      <CardArt card={card} size="lg" className="mx-auto" />

      {frozen && (
        <p role="status" className="mt-4 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-sm text-info">
          {t('cards.frozenBanner')}
        </p>
      )}
      {card.singleUseConsumed && (
        <p role="status" className="mt-4 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-muted">
          {t('cards.consumedBanner')}
        </p>
      )}

      <div className="mt-5 flex flex-wrap gap-2">
        {/* Optimistic (see `useFreeze`): the badge flips at once, so no spinner. */}
        <Button
          variant="outline"
          size="sm"
          aria-pressed={frozen}
          onClick={() => freeze.mutate(!frozen)}
        >
          <Snowflake className="h-4 w-4" aria-hidden />
          {frozen ? t('cards.unfreeze') : t('cards.freeze')}
        </Button>

        <Link href={`/cards/${id}/controls`}>
          <Button variant="outline" size="sm">
            <Settings2 className="h-4 w-4" aria-hidden /> {t('cards.controls')}
          </Button>
        </Link>

        {card.type === 'physical' && (
          <Link href={`/cards/${id}/order`}>
            <Button variant="outline" size="sm">
              <Truck className="h-4 w-4" aria-hidden /> {t('cards.orderPhysical')}
            </Button>
          </Link>
        )}
      </div>

      {/* --- Secrets ---------------------------------------------------------- */}
      <section className="mt-6 space-y-3" aria-label={t('cards.number')}>
        <RevealField
          label={t('cards.number')}
          value={secrets ? formatPan(secrets.pan) : null}
          onReveal={doReveal}
          revealing={reveal.isPending}
        />
        <div className="grid grid-cols-2 gap-3">
          <RevealField
            label={t('cards.cvv')}
            value={secrets?.cvv ?? null}
            onReveal={doReveal}
            revealing={reveal.isPending}
          />
          <RevealField
            label={t('cards.expiry')}
            value={expiryLabel(card.expMonth, card.expYear)}
            onReveal={() => {}}
          />
        </div>
        {secrets && <RevealCountdown seconds={left} />}
        {reveal.error && !stepUpOpen && <ErrorState message={t('cards.revealFailed')} />}
      </section>

      {freeze.error && (
        <div className="mt-3">
          <ErrorState message={freeze.error.message} />
        </div>
      )}

      {/* --- Apple Pay / Google Pay (P5.11) ---------------------------------- */}
      <WalletSection card={card} tokens={walletTokens ?? []} />

      {/* --- A simulated purchase --------------------------------------------- */}
      {!frozen && !card.singleUseConsumed && card.status === 'active' && (
        <TryPurchase cardId={id} token={card.networkToken} asset={card.asset} />
      )}

      {/* --- Delivery --------------------------------------------------------- */}
      {physicalOrder && (
        <section className="mt-6">
          <DeliveryTracker
            status={physicalOrder.status}
            trackingRef={physicalOrder.trackingRef}
            address={physicalOrder.address}
          />
        </section>
      )}

      {/* --- Transactions ----------------------------------------------------- */}
      <section className="mt-8" aria-label={t('cards.transactions')}>
        <h2 className="mb-3 text-sm font-bold tracking-[0.12em] text-muted">
          {t('cards.transactions').toUpperCase()}
        </h2>

        {transactions.length === 0 ? (
          <EmptyState icon={Settings2} title={t('cards.noTransactions')} body={t('cards.noTransactionsBody')} />
        ) : (
          <ul className="flex flex-col gap-2">
            {transactions.map((tx) => (
              <li key={tx.id}>
                {/*
                  The whole row opens the transaction (P5.11) — the detail P05
                  §Outputs lists and M05 §2 describes as "auth→capture status,
                  refund". A row that looked tappable and was not is how a
                  missing screen hid for a phase.
                */}
                <Link
                  href={`/cards/${id}/transactions/${tx.id}`}
                  aria-label={`${t('cards.txOpen')}: ${tx.merchantName}, ${tx.amount} ${card.asset}`}
                  className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2.5 transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 truncate text-sm font-medium text-text">
                      {tx.merchantName}
                      {tx.wallet && (
                        <span className="inline-flex items-center gap-0.5 text-xs font-normal text-muted">
                          <Smartphone className="h-3 w-3" aria-hidden />
                          {t('cards.viaWallet', { wallet: tx.wallet === 'apple_pay' ? 'Apple Pay' : 'Google Pay' })}
                        </span>
                      )}
                    </p>
                    <p className="truncate text-xs text-muted">
                      {formatRelative(tx.createdAt)}
                      {tx.declineReason ? ` · ${tx.declineReason}` : ''}
                      {Number(tx.refunded) > 0 ? ` · ${t('cards.txRefunded')} ${tx.refunded}` : ''}
                      {Number(tx.disputed) > 0 ? ` · ${t('cards.txDisputed')} ${tx.disputed}` : ''}
                    </p>
                  </div>
                  <div className="shrink-0 text-end">
                    <Amount
                      value={tx.amount}
                      asset={card.asset}
                      direction={tx.status === 'declined' ? undefined : 'out'}
                      size="sm"
                    />
                    <StatusPill status={tx.status.replace('_', ' ')} className="mt-1" />
                  </div>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted rtl:rotate-180" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/*
        Rendered conditionally rather than passed an `open` prop: the dialog has
        no such prop, and mounting it only when needed means the password field
        does not exist in the DOM the rest of the time.

        The `reason` is shown verbatim, so it says what is actually being
        unlocked — "confirm it's you" with no object is the phrasing that trains
        people to approve anything.
      */}
      {stepUpOpen && (
        <StepUpDialog
          reason={t('cards.revealStepUp', { last4: card.last4 })}
          onCancel={() => setStepUpOpen(false)}
          onVerified={() => {
            setStepUpOpen(false);
            doReveal();
          }}
        />
      )}
    </div>
  );
}

/**
 * The simulated purchase.
 *
 * This is the only way to exercise an authorization without a merchant
 * application, which is M06. It lives on the card rather than on a separate
 * screen because a purchase is something that happens *to a card*, and putting
 * it anywhere else would mean choosing a card twice.
 */
function TryPurchase({ cardId, token, asset }: { cardId: string; token: string; asset: string }) {
  const t = useT();
  const router = useRouter();
  const { merchants } = useSimMerchants();
  const authorize = useAuthorize(cardId);

  const [merchantId, setMerchantId] = useState('mrc-daily-grocer');
  const [amount, setAmount] = useState('42.50');
  const [channel, setChannel] = useState<Channel>('online');

  return (
    <section className="mt-8 rounded-xl border border-dashed border-border p-4">
      <h2 className="text-sm font-semibold text-text">{t('cards.tryPurchase')}</h2>
      <p className="mt-0.5 text-xs text-muted">{t('cards.tryPurchaseBody')}</p>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted">{t('cards.merchant')}</span>
          <select
            value={merchantId}
            onChange={(e) => setMerchantId(e.target.value)}
            className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {(merchants ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted">{t('cards.amount')}</span>
          <input
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
            className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-end font-mono text-sm tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted">{t('cards.channel')}</span>
          <select
            value={channel}
            onChange={(e) => setChannel(e.target.value as Channel)}
            className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <option value="online">{t('cards.channelOnline')}</option>
            <option value="pos">{t('cards.channelPos')}</option>
            <option value="atm">{t('cards.channelAtm')}</option>
            <option value="contactless">{t('cards.channelContactless')}</option>
          </select>
        </label>
      </div>

      {authorize.error && (
        <div className="mt-3">
          <ErrorState message={authorize.error.message} />
        </div>
      )}

      {authorize.data?.status === 'approved' && (
        <p role="status" className="mt-3 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success">
          {t('cards.purchaseApproved', {
            amount: `${authorize.data.amount} ${authorize.data.asset}`,
            merchant: authorize.data.merchantName,
          })}
        </p>
      )}

      <Button
        className="mt-4"
        block
        loading={authorize.isPending}
        onClick={() =>
          authorize.mutate(
            { token, merchantId, amount, asset, channel },
            {
              onSuccess: (res) => {
                // A challenge takes over the screen; an approval stays here.
                if (res.status === 'pending_3ds' && res.challengeId) {
                  const q = new URLSearchParams({
                    challengeId: res.challengeId,
                    authorizationId: res.authorizationId,
                    cardId,
                    merchant: res.merchantName,
                    amount: res.amount,
                    asset: res.asset,
                    expiresAt: res.expiresAt ?? '',
                    ...(res.demoCode ? { demo: res.demoCode } : {}),
                  });
                  router.push(`/cards/3ds?${q.toString()}`);
                }
              },
            },
          )
        }
      >
        {t('cards.pay')}
      </Button>
    </section>
  );
}
