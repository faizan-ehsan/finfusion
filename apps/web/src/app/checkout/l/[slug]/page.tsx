'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { ArrowRight, FlaskConical, ShieldQuestion } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { checkout, checkoutErrorText, isAmount, type PublicLink } from '@/lib/checkout';
import { Button } from '@/components/ui/button';
import { Amount, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { CheckoutFooter, CheckoutFrame, MerchantHeader } from '@/components/checkout/checkout-parts';

/**
 * `/checkout/l/[slug]` — a merchant's payment link or static QR code (M06).
 *
 * Reusable: every visit opens a fresh checkout session at the link's price, or
 * at the amount the customer types inside the link's range — what a printed QR
 * code on a shop counter needs. The page then hands over to the hosted
 * checkout, which owns everything about paying.
 *
 * Distinct from `/pay/[token]`, the person-to-person payment link M03 shipped:
 * that one pays a person's wallet, this one opens a checkout at a business.
 */
export default function MerchantLinkPage() {
  const { slug } = useParams<{ slug: string }>();
  const router = useRouter();
  const t = useT();
  const [link, setLink] = useState<PublicLink | null>(null);
  const [missing, setMissing] = useState(false);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    checkout
      .link(slug)
      .then(setLink)
      .catch(() => setMissing(true));
  }, [slug]);

  async function open() {
    if (!link || busy) return;
    setBusy(true);
    setError(null);
    try {
      const session = await checkout.openLink(slug, link.amount ? {} : { amount: amount.trim() });
      router.push(`/checkout/${session.id}`);
    } catch (e) {
      setError(checkoutErrorText(t, e));
      setBusy(false);
    }
  }

  if (missing || (link && !link.available)) {
    return (
      <CheckoutFrame brand={link?.merchant}>
        <div className="mx-auto mt-6 max-w-md rounded-2xl border border-border bg-surface p-8 text-center shadow-e1" role="status">
          <ShieldQuestion className="mx-auto h-10 w-10 text-muted" aria-hidden />
          <h1 className="mt-4 font-display text-xl font-bold">{t('checkout.linkUnavailable')}</h1>
          {link?.unavailableReason && <p className="mx-auto mt-2 max-w-xs text-sm text-muted">{link.unavailableReason}</p>}
        </div>
      </CheckoutFrame>
    );
  }

  if (!link) {
    return (
      <CheckoutFrame>
        <div className="mx-auto mt-6 max-w-md">
          <RowSkeleton rows={4} />
        </div>
      </CheckoutFrame>
    );
  }

  const hint =
    link.minAmount && link.maxAmount
      ? t('checkout.linkRange', { min: link.minAmount, max: link.maxAmount, asset: link.asset })
      : link.minAmount
        ? t('checkout.linkMin', { min: link.minAmount, asset: link.asset })
        : link.maxAmount
          ? t('checkout.linkMax', { max: link.maxAmount, asset: link.asset })
          : null;
  const valid = Boolean(link.amount) || isAmount(amount);

  return (
    <CheckoutFrame brand={link.merchant}>
      <div className="mx-auto mt-2 max-w-md space-y-5">
        {link.mode === 'test' && (
          <div role="note" className="flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm font-semibold">
            <FlaskConical className="h-4 w-4 shrink-0 text-warning" aria-hidden />
            {t('checkout.testMode')}
          </div>
        )}
        <MerchantHeader brand={link.merchant} title={link.title} />
        {link.description && (
          <p className="text-sm text-muted">
            <bdi>{link.description}</bdi>
          </p>
        )}

        <section className="rounded-2xl border border-border bg-surface p-5 shadow-e2">
          {link.amount ? (
            <div className="py-4 text-center">
              <Amount value={link.amount} asset={link.asset} size="hero" />
            </div>
          ) : (
            <div>
              <label htmlFor="link-amount" className="mb-2 block text-sm font-medium">
                {t('checkout.linkAmount')}
              </label>
              <div className="relative">
                <input
                  id="link-amount"
                  inputMode="decimal"
                  dir="ltr"
                  autoComplete="off"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                  placeholder="0.00"
                  aria-describedby={hint ? 'link-amount-hint' : undefined}
                  className="h-16 w-full rounded-xl border border-border bg-bg px-4 pe-20 text-center font-display text-3xl font-bold tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                />
                <span className="pointer-events-none absolute end-5 top-1/2 -translate-y-1/2 font-semibold text-muted">{link.asset}</span>
              </div>
              {hint && (
                <p id="link-amount-hint" className="mt-2 text-xs text-muted">
                  {hint}
                </p>
              )}
            </div>
          )}

          {error && (
            <div className="mt-4">
              <ErrorState message={error} />
            </div>
          )}

          <Button className="mt-5" block size="lg" variant="gradient" loading={busy} disabled={!valid} onClick={() => void open()}>
            {t('checkout.linkContinue')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
          </Button>
        </section>
        <CheckoutFooter brand={link.merchant} />
      </div>
    </CheckoutFrame>
  );
}
