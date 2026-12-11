'use client';

import { BadgeCheck, Check, Lock, ShieldAlert } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { Amount } from '@/components/pay/shared';
import { Logo } from '@/components/ui/logo';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import type { CheckoutBrand, CheckoutLineItem } from '@/lib/checkout';

/**
 * The pieces the hosted checkout and the payment-link page share: the frame
 * with the merchant's identity, the order summary, and the footer that says
 * who is actually handling the money.
 *
 * Anything the merchant wrote — their name, a description, item names, their
 * message — is wrapped in <bdi>. It is in whatever language they typed, not the
 * reader's, and without isolation an English sentence inside the Urdu page has
 * its trailing "!" moved to the front by the bidi algorithm.
 */

/** The merchant's mark: their logo, or their initial on their accent colour. */
export function MerchantMark({ brand, size = 'md' }: { brand: CheckoutBrand; size?: 'md' | 'lg' }) {
  const box = size === 'lg' ? 'h-14 w-14 text-xl' : 'h-11 w-11 text-base';
  if (brand.logoUrl) {
    return (
      // A plain <img>: a merchant's own https logo can be on any host, and
      // next/image would need every one of them allow-listed in config.
      <img src={brand.logoUrl} alt="" className={cn(box, 'rounded-xl border border-border bg-surface object-contain')} />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(box, 'grid place-items-center rounded-xl font-display font-bold text-white shadow-e1')}
      style={{ backgroundColor: brand.accentColor }}
    >
      {brand.name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

/** The page frame: a thin bar in the merchant's colour, the controls, the content. */
export function CheckoutFrame({ brand, children }: { brand?: CheckoutBrand; children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-bg">
      <div aria-hidden className="h-1 w-full" style={{ backgroundColor: brand?.accentColor ?? 'var(--color-primary)' }} />
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-4">
        <Logo className="h-7" />
        <div className="flex items-center gap-2">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </div>
      <div className="mx-auto max-w-5xl px-4 pb-12">{children}</div>
    </main>
  );
}

/** Who is being paid, and whether FinFusion has verified them. */
export function MerchantHeader({ brand, title }: { brand: CheckoutBrand; title: string }) {
  const t = useT();
  return (
    <div className="flex items-center gap-4">
      <MerchantMark brand={brand} size="lg" />
      <div className="min-w-0">
        <p className="text-sm text-muted">
          {/* A payment link's title is the merchant's words; the session page passes our own. */}
          <bdi>{title}</bdi>
        </p>
        <h1 className="truncate font-display text-2xl font-bold">
          <bdi>{brand.name}</bdi>
        </h1>
        <p
          className={cn(
            'mt-0.5 inline-flex items-center gap-1 text-xs font-medium',
            brand.verified ? 'text-success' : 'text-muted',
          )}
        >
          {brand.verified ? <BadgeCheck className="h-3.5 w-3.5" aria-hidden /> : <ShieldAlert className="h-3.5 w-3.5" aria-hidden />}
          {brand.verified ? t('checkout.verified') : t('checkout.unverified')}
        </p>
      </div>
    </div>
  );
}

export function OrderSummary({
  items,
  amount,
  asset,
  description,
  reference,
}: {
  items: CheckoutLineItem[];
  amount: string;
  asset: string;
  description: string | null;
  reference: string | null;
}) {
  const t = useT();
  return (
    <section aria-labelledby="order-summary" className="rounded-2xl border border-border bg-surface p-5 shadow-e1">
      <h2 id="order-summary" className="text-sm font-semibold text-muted">
        {t('checkout.summary')}
      </h2>
      {description && (
        <p className="mt-2 text-sm">
          <bdi>{description}</bdi>
        </p>
      )}
      {items.length > 0 && (
        <ul className="mt-4 divide-y divide-border">
          {items.map((item, i) => (
            <li key={`${item.name}-${i}`} className="flex items-start justify-between gap-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">
                  <bdi>{item.name}</bdi>
                </p>
                <p className="text-xs text-muted">
                  <bdi dir="ltr">
                    {item.quantity} × {item.unitAmount}
                  </bdi>
                </p>
              </div>
              <Amount value={item.amount} asset={asset} size="sm" />
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 flex items-end justify-between border-t border-border pt-4">
        <span className="text-sm font-semibold">{t('checkout.total')}</span>
        <Amount value={amount} asset={asset} size="lg" />
      </div>
      {reference && <p className="mt-2 text-xs text-muted">{t('checkout.reference', { reference })}</p>}
    </section>
  );
}

/** One way to pay, as a large radio card — the hosted checkout's and the subscription page's. */
export function MethodOption({
  checked,
  onSelect,
  icon,
  title,
  body,
  name = 'method',
}: {
  checked: boolean;
  onSelect: () => void;
  icon: React.ReactNode;
  title: string;
  body: string;
  name?: string;
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer items-center gap-3 rounded-xl border p-3 transition-colors focus-within:ring-2 focus-within:ring-primary/40',
        checked ? 'border-primary bg-primary/5 ring-1 ring-primary/30' : 'border-border hover:bg-surface-2',
      )}
    >
      <input type="radio" name={name} className="sr-only" checked={checked} onChange={onSelect} />
      <span className={cn('grid h-10 w-10 place-items-center rounded-lg', checked ? 'bg-primary text-primary-fg' : 'bg-surface-2 text-muted')}>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{title}</span>
        <span className="block text-xs text-muted">{body}</span>
      </span>
      <span
        aria-hidden
        className={cn('grid h-5 w-5 place-items-center rounded-full border-2', checked ? 'border-primary bg-primary' : 'border-border')}
      >
        {checked && <Check className="h-3 w-3 text-primary-fg" />}
      </span>
    </label>
  );
}

export function CheckoutFooter({ brand }: { brand: CheckoutBrand }) {
  const t = useT();
  return (
    <footer className="mt-8 space-y-2 text-center text-xs text-muted">
      <p className="inline-flex items-center gap-1.5">
        <Lock className="h-3.5 w-3.5" aria-hidden /> {t('checkout.secured')}
      </p>
      <p className="flex flex-wrap items-center justify-center gap-3">
        {brand.supportEmail && (
          <a className="underline-offset-4 hover:underline" href={`mailto:${brand.supportEmail}`}>
            {t('checkout.support', { email: brand.supportEmail })}
          </a>
        )}
        {brand.termsUrl && (
          <a className="underline-offset-4 hover:underline" href={brand.termsUrl} target="_blank" rel="noopener noreferrer">
            {t('checkout.terms')}
          </a>
        )}
      </p>
    </footer>
  );
}
