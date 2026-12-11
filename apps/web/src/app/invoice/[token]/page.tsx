'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { AlertTriangle, ArrowRight, Ban, Check, Download, FlaskConical, ShieldQuestion } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import { cn } from '@/lib/cn';
import { ApiError } from '@/lib/api';
import { checkout, checkoutErrorText, invoicePdfPath, isAmount, type PublicInvoice } from '@/lib/checkout';
import { Button } from '@/components/ui/button';
import { Amount, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { CheckoutFooter, CheckoutFrame, MerchantHeader } from '@/components/checkout/checkout-parts';

/**
 * `/invoice/[token]` — an invoice as its customer sees it (M06, P6.5).
 *
 * The link in the email, or behind the in-app notification. It shows the whole
 * bill — lines, tax, what has been paid, what is still owed and by when — and
 * hands over to the hosted checkout for the paying itself, for all of what is
 * owed or, where the business allows, part of it. The checkout brings the
 * customer back here, where the invoice shows the payment against it.
 *
 * Public: the token is the credential, as it is for any invoicing product.
 */
export default function HostedInvoicePage() {
  const { token } = useParams<{ token: string }>();
  const router = useRouter();
  const t = useT();
  const { locale } = useDirection();
  const [inv, setInv] = useState<PublicInvoice | null>(null);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [part, setPart] = useState(false);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setInv(await checkout.invoice(token));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setLoadError(checkoutErrorText(t, e));
    }
  }, [token, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const { day, dayTime } = useMemo(() => {
    const tag = locale === 'ur' ? 'ur-PK' : 'en-GB';
    const date = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'long', year: 'numeric', numberingSystem: 'latn' });
    const withTime = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', numberingSystem: 'latn' });
    return {
      day: (iso: string | null) => (iso ? date.format(new Date(iso)) : '—'),
      // A due date close at hand carries its time: "due today" needs "by when",
      // and on the sandbox clock a 14-day invoice is due in 14 minutes.
      dayTime: (iso: string) => {
        const d = new Date(iso);
        return Math.abs(d.getTime() - Date.now()) < 36 * 3_600_000 ? withTime.format(d) : date.format(d);
      },
    };
  }, [locale]);

  async function pay() {
    if (!inv || busy) return;
    setBusy(true);
    setError(null);
    try {
      const session = await checkout.payInvoice(token, part ? { amount: amount.trim() } : {});
      router.push(`/checkout/${session.id}`);
    } catch (e) {
      setError(checkoutErrorText(t, e));
      setBusy(false);
    }
  }

  if (missing) {
    return (
      <CheckoutFrame>
        <StateCard icon={<ShieldQuestion className="h-10 w-10 text-muted" aria-hidden />} title={t('invoice.notFoundTitle')} body={t('invoice.notFoundBody')} />
      </CheckoutFrame>
    );
  }
  if (!inv) {
    return (
      <CheckoutFrame>
        <div className="mx-auto mt-6 max-w-3xl">{loadError ? <ErrorState message={loadError} onRetry={() => void load()} /> : <RowSkeleton rows={6} />}</div>
      </CheckoutFrame>
    );
  }

  const name = inv.merchant.name;
  const statusLabel =
    inv.status === 'paid'
      ? t('invoice.statusPaid')
      : inv.status === 'void'
        ? t('invoice.statusVoid')
        : inv.status === 'partially_paid'
          ? t('invoice.statusPartial')
          : t('invoice.statusOpen');
  const partValid = !part || (isAmount(amount) && Number(amount) >= Number(inv.minimumPayment) && Number(amount) <= Number(inv.amountDue));

  return (
    <CheckoutFrame brand={inv.merchant}>
      {inv.mode === 'test' && (
        <div role="note" className="mb-5 flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm font-semibold">
          <FlaskConical className="h-4 w-4 shrink-0 text-warning" aria-hidden />
          {t('invoice.testMode')}
        </div>
      )}

      {inv.status === 'paid' && (
        <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} role="status" className="mb-5 flex items-start gap-3 rounded-2xl border border-success/30 bg-success/10 p-4">
          <Check className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
          <div>
            <p className="font-semibold">{t('invoice.paidTitle')}</p>
            <p className="text-sm text-muted">{t('invoice.paidBody', { name, amount: inv.total, asset: inv.asset })}</p>
          </div>
        </motion.div>
      )}
      {inv.status === 'void' && (
        <div role="status" className="mb-5 flex items-start gap-3 rounded-2xl border border-border bg-surface-2 p-4">
          <Ban className="mt-0.5 h-5 w-5 shrink-0 text-muted" aria-hidden />
          <div>
            <p className="font-semibold">{t('invoice.voidTitle')}</p>
            <p className="text-sm text-muted">{t('invoice.voidBody', { name })}</p>
          </div>
        </div>
      )}

      <div className="grid gap-6 md:grid-cols-[1fr_minmax(0,22rem)] md:items-start">
        {/* --- The bill --------------------------------------------------------------- */}
        <article className="space-y-5">
          <MerchantHeader brand={inv.merchant} title={t('invoice.title', { number: inv.number })} />

          <div className="grid gap-4 rounded-2xl border border-border bg-surface p-5 shadow-e1 sm:grid-cols-3">
            <Meta label={t('invoice.billTo')}>
              <bdi className="font-medium">{inv.billTo.name ?? inv.billTo.email ?? '—'}</bdi>
              {inv.billTo.name && inv.billTo.email && (
                <bdi dir="ltr" className="block truncate text-xs text-muted">
                  {inv.billTo.email}
                </bdi>
              )}
            </Meta>
            <Meta label={t('invoice.issued')}>{day(inv.sentAt)}</Meta>
            <Meta label={t('invoice.due')}>
              <span className={cn(inv.overdue && 'font-semibold text-danger')}>{dayTime(inv.dueAt)}</span>
              {inv.overdue && (
                <span className="ms-2 inline-flex items-center gap-1 rounded-full bg-danger/10 px-2 py-0.5 text-[11px] font-semibold text-danger">
                  <AlertTriangle className="h-3 w-3" aria-hidden />
                  {t('invoice.overdue')}
                </span>
              )}
            </Meta>
          </div>

          <section aria-labelledby="invoice-items" className="rounded-2xl border border-border bg-surface p-5 shadow-e1">
            <div className="flex items-center justify-between gap-3">
              <h2 id="invoice-items" className="text-sm font-semibold text-muted">
                {t('invoice.items')}
              </h2>
              <span
                className={cn(
                  'rounded-full px-2.5 py-1 text-xs font-semibold',
                  inv.status === 'paid' ? 'bg-success/12 text-success' : inv.status === 'void' ? 'bg-surface-2 text-muted' : 'bg-primary/10 text-primary',
                )}
              >
                {statusLabel}
              </span>
            </div>
            <ul className="mt-3 divide-y divide-border">
              {inv.items.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-4 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      <bdi>{item.description}</bdi>
                    </p>
                    <p className="mt-0.5 text-xs text-muted">
                      <bdi dir="ltr">{t('invoice.lineDetail', { quantity: item.quantity, price: item.unitAmount })}</bdi>
                      {item.taxRate !== '0' && (
                        <span className="ms-1.5">
                          ·<bdi className="ms-1.5">{t('invoice.lineTax', { label: inv.taxLabel, rate: item.taxRate })}</bdi>
                        </span>
                      )}
                    </p>
                  </div>
                  <Amount value={item.subtotal} asset={inv.asset} size="sm" />
                </li>
              ))}
            </ul>
            <dl className="mt-3 space-y-1.5 border-t border-border pt-3 text-sm">
              <Row label={t('invoice.subtotal')} value={inv.subtotal} asset={inv.asset} />
              <Row label={inv.taxLabel} value={inv.tax} asset={inv.asset} />
              <Row label={t('invoice.total')} value={inv.total} asset={inv.asset} strong />
              {Number(inv.amountPaid) > 0 && <Row label={t('invoice.paid')} value={inv.amountPaid} asset={inv.asset} muted />}
              <Row label={t('invoice.amountDue')} value={inv.amountDue} asset={inv.asset} strong />
            </dl>
            {inv.merchantTaxId && <p className="mt-3 text-xs text-muted">{t('invoice.taxId', { id: inv.merchantTaxId })}</p>}
          </section>

          {inv.payments.length > 0 && (
            <section aria-labelledby="invoice-payments" className="rounded-2xl border border-border bg-surface p-5 shadow-e1">
              <h2 id="invoice-payments" className="text-sm font-semibold text-muted">
                {t('invoice.paymentsTitle')}
              </h2>
              <ul className="mt-2 divide-y divide-border">
                {inv.payments.map((p, i) => (
                  <li key={`${p.paidAt}-${i}`} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                    <span>
                      {p.method === 'finfusion' ? t('invoice.paidWithFinfusion') : t('invoice.paidRecorded')}
                      <span className="ms-2 text-xs text-muted">{day(p.paidAt)}</span>
                    </span>
                    <Amount value={p.amount} asset={inv.asset} size="sm" />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(inv.notes || inv.footer) && (
            <section className="space-y-2 text-sm">
              {inv.notes && (
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">{t('invoice.notes')}</h2>
                  <p className="mt-1 whitespace-pre-line">
                    <bdi>{inv.notes}</bdi>
                  </p>
                </div>
              )}
              {inv.footer && (
                <p className="whitespace-pre-line text-xs text-muted">
                  <bdi>{inv.footer}</bdi>
                </p>
              )}
            </section>
          )}
        </article>

        {/* --- Paying it ---------------------------------------------------------------- */}
        <aside className="md:sticky md:top-20">
          <section aria-labelledby="pay-heading" className="rounded-2xl border border-border bg-surface p-5 shadow-e2">
            <h2 id="pay-heading" className="font-display text-lg font-bold">
              {inv.payable ? t('invoice.payTitle') : t('invoice.amountDue')}
            </h2>
            <div className="py-4 text-center">
              <Amount value={inv.amountDue} asset={inv.asset} size="hero" />
            </div>

            {inv.payable && (
              <>
                {inv.allowPartial && (
                  <fieldset className="space-y-2">
                    <legend className="sr-only">{t('invoice.payTitle')}</legend>
                    {[false, true].map((isPart) => (
                      <label
                        key={String(isPart)}
                        className={cn(
                          'flex cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm transition-colors',
                          part === isPart ? 'border-primary bg-primary/5 ring-1 ring-primary/30' : 'border-border hover:border-primary/40',
                        )}
                      >
                        <input
                          type="radio"
                          name="pay-how"
                          value={isPart ? 'part' : 'all'}
                          aria-label={isPart ? t('invoice.payPart') : t('invoice.payAll')}
                          className="h-4 w-4 accent-[var(--color-primary)]"
                          checked={part === isPart}
                          onChange={() => setPart(isPart)}
                        />
                        <span aria-hidden>{isPart ? t('invoice.payPart') : t('invoice.payAll')}</span>
                      </label>
                    ))}
                    {part && (
                      <div className="pt-1">
                        <label htmlFor="part-amount" className="mb-1.5 block text-sm font-medium">
                          {t('invoice.partLabel')}
                        </label>
                        <div className="relative">
                          <input
                            id="part-amount"
                            inputMode="decimal"
                            dir="ltr"
                            autoComplete="off"
                            value={amount}
                            onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                            placeholder="0.00"
                            aria-describedby="part-hint"
                            aria-invalid={amount !== '' && !partValid}
                            className="h-12 w-full rounded-xl border border-border bg-bg px-4 pe-16 text-lg font-semibold tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                          />
                          <span className="pointer-events-none absolute end-4 top-1/2 -translate-y-1/2 text-sm font-semibold text-muted">{inv.asset}</span>
                        </div>
                        <p id="part-hint" className="mt-1.5 text-xs text-muted">
                          {t('invoice.partHint', { min: inv.minimumPayment, max: inv.amountDue, asset: inv.asset })}
                        </p>
                      </div>
                    )}
                  </fieldset>
                )}

                {error && (
                  <div className="mt-4">
                    <ErrorState message={error} />
                  </div>
                )}

                <Button className="mt-5" block size="lg" variant="gradient" loading={busy} disabled={!partValid} onClick={() => void pay()}>
                  {t('invoice.payButton', { amount: part ? (isAmount(amount) ? amount : '0.00') : inv.amountDue, asset: inv.asset })}
                  <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                </Button>
                <p className="mt-2 text-center text-xs text-muted">{t('invoice.payNote')}</p>
              </>
            )}

            <a
              href={invoicePdfPath(token)}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-4 flex items-center justify-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm font-medium transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <Download className="h-4 w-4" aria-hidden />
              {t('invoice.download')}
            </a>
          </section>
        </aside>
      </div>

      <CheckoutFooter brand={inv.merchant} />
    </CheckoutFrame>
  );
}

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium text-muted">{label}</p>
      <div className="mt-1 text-sm">{children}</div>
    </div>
  );
}

function Row({ label, value, asset, strong, muted }: { label: string; value: string; asset: string; strong?: boolean; muted?: boolean }) {
  return (
    <div className={cn('flex items-center justify-between gap-3', strong && 'font-semibold', muted && 'text-muted')}>
      <dt>
        <bdi>{label}</bdi>
      </dt>
      <dd>
        <Amount value={value} asset={asset} size="sm" />
      </dd>
    </div>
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
