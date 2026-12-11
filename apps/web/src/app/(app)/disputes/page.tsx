'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { ArrowRight, ShieldAlert, ShieldCheck, ShoppingBag } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { DisputeReasonText, DisputeStatePill, OpenDisputeDialog } from '@/components/customer/parts';
import { Money } from '@/components/merchant/ui';
import { checkout, checkoutErrorText, DISPUTE_WINDOW_DAYS, type CustomerDispute, type CustomerPayment } from '@/lib/checkout';
import { useT } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';

const PAGE = 20;

/**
 * `/disputes` — the customer's resolution center (M06 disputes, P6.11).
 *
 * Two lists on one page, because they are one task: the disputes already open
 * (and how each stands), and the purchases that could still be disputed, each
 * with the action beside it. A purchase can also be disputed from its
 * transaction detail (screen 15); both open the same dialog.
 *
 * Only live payments to FinFusion businesses are here — test-mode payments are
 * the business's sandbox, not anybody's money.
 */
export default function DisputesPage() {
  const t = useT();
  const [disputes, setDisputes] = useState<CustomerDispute[] | null>(null);
  const [disputesCursor, setDisputesCursor] = useState<string | null>(null);
  const [purchases, setPurchases] = useState<CustomerPayment[] | null>(null);
  const [purchasesCursor, setPurchasesCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState<'disputes' | 'purchases' | null>(null);
  const [disputing, setDisputing] = useState<CustomerPayment | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [d, p] = await Promise.all([checkout.myDisputes({ limit: PAGE }), checkout.myPayments({ limit: PAGE })]);
      setDisputes(d.data);
      setDisputesCursor(d.meta.nextCursor);
      setPurchases(p.data);
      setPurchasesCursor(p.meta.nextCursor);
    } catch (e) {
      setError(checkoutErrorText(t, e));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function loadMore(which: 'disputes' | 'purchases') {
    setMore(which);
    try {
      if (which === 'disputes' && disputesCursor) {
        const d = await checkout.myDisputes({ limit: PAGE, cursor: disputesCursor });
        setDisputes((prev) => [...(prev ?? []), ...d.data]);
        setDisputesCursor(d.meta.nextCursor);
      }
      if (which === 'purchases' && purchasesCursor) {
        const p = await checkout.myPayments({ limit: PAGE, cursor: purchasesCursor });
        setPurchases((prev) => [...(prev ?? []), ...p.data]);
        setPurchasesCursor(p.meta.nextCursor);
      }
    } catch (e) {
      setError(checkoutErrorText(t, e));
    } finally {
      setMore(null);
    }
  }

  const loading = !error && (disputes === null || purchases === null);

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('c.disp.title')} />
      <p className="-mt-4 mb-8 text-sm text-muted">{t('c.disp.intro')}</p>

      {error && <ErrorState message={error} onRetry={() => void load()} />}
      {loading && <RowSkeleton rows={4} />}

      {disputes && purchases && (
        <div className="space-y-10">
          <section aria-labelledby="your-disputes">
            <h2 id="your-disputes" className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">
              {t('c.disp.yours')}
            </h2>
            {disputes.length === 0 ? (
              <EmptyState icon={ShieldCheck} title={t('c.disp.yoursEmpty')} body={t('c.disp.yoursEmptyBody')} />
            ) : (
              <ul className="space-y-2" data-testid="dispute-list">
                {disputes.map((d, i) => (
                  <DisputeRow key={d.id} d={d} index={i} />
                ))}
              </ul>
            )}
            {disputesCursor && (
              <Button variant="ghost" className="mt-3" loading={more === 'disputes'} onClick={() => void loadMore('disputes')}>
                {t('c.common.more')}
              </Button>
            )}
          </section>

          <section aria-labelledby="your-purchases">
            <h2 id="your-purchases" className="text-xs font-semibold uppercase tracking-wider text-muted">
              {t('c.disp.purchases')}
            </h2>
            <p className="mb-3 mt-1 text-sm text-muted">{t('c.disp.purchasesBody', { days: DISPUTE_WINDOW_DAYS })}</p>
            {purchases.length === 0 ? (
              <EmptyState icon={ShoppingBag} title={t('c.disp.purchasesEmpty')} body={t('c.disp.purchasesEmptyBody')} />
            ) : (
              <ul className="space-y-2" data-testid="purchase-list">
                {purchases.map((p, i) => (
                  <PurchaseRow key={p.id} p={p} index={i} onDispute={() => setDisputing(p)} />
                ))}
              </ul>
            )}
            {purchasesCursor && (
              <Button variant="ghost" className="mt-3" loading={more === 'purchases'} onClick={() => void loadMore('purchases')}>
                {t('c.common.more')}
              </Button>
            )}
          </section>
        </div>
      )}

      <OpenDisputeDialog payment={disputing} open={disputing !== null} onClose={() => setDisputing(null)} />
    </div>
  );
}

function DisputeRow({ d, index }: { d: CustomerDispute; index: number }) {
  const t = useT();
  const f = useFmt();
  return (
    <motion.li initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: Math.min(index, 10) * 0.03 }}>
      <Link
        href={`/disputes/${d.id}`}
        className="flex items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3 transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">
          <ShieldAlert className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{d.merchant?.name ?? t('c.disp.aBusiness')}</p>
          <p className="truncate text-xs text-muted">
            <DisputeReasonText code={d.reasonCode} />
            {' · '}
            {t('c.disp.opened', { date: f.date(d.createdAt) })}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Money value={d.amount} asset={d.asset} strong />
          <DisputeStatePill state={d.state} />
        </div>
        <ArrowRight className="h-4 w-4 shrink-0 text-muted rtl:rotate-180" aria-hidden />
      </Link>
    </motion.li>
  );
}

function PurchaseRow({ p, index, onDispute }: { p: CustomerPayment; index: number; onDispute: () => void }) {
  const t = useT();
  const f = useFmt();
  const canDispute = !p.dispute && Number(p.disputable) > 0;
  const windowClosed = p.disputeWindowEndsAt !== null && Date.parse(p.disputeWindowEndsAt) <= Date.now();
  return (
    <motion.li
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index, 10) * 0.03 }}
      className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3"
    >
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">
        <ShoppingBag className="h-5 w-5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{p.merchant.name}</p>
        <p className="truncate text-xs text-muted">
          {p.paidAt ? f.date(p.paidAt) : '—'}
          {p.description ? (
            <>
              {' · '}
              <bdi>{p.description}</bdi>
            </>
          ) : null}
        </p>
      </div>
      <Money value={p.amount} asset={p.asset} strong className="shrink-0" />
      <div className="flex w-full justify-end sm:w-auto">
        {p.dispute ? (
          <Link href={`/disputes/${p.dispute.id}`} className="inline-flex items-center gap-1 text-sm font-semibold text-primary hover:underline">
            {t('c.disp.view')}
            <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
          </Link>
        ) : canDispute ? (
          <Button size="sm" variant="outline" onClick={onDispute} aria-label={t('c.disp.disputeAria', { name: p.merchant.name, amount: p.amount, asset: p.asset })}>
            {t('c.disp.dispute')}
          </Button>
        ) : (
          <span className="rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-xs font-medium text-muted">
            {windowClosed ? t('c.disp.windowClosedTag') : t('c.disp.nothingLeftTag')}
          </span>
        )}
      </div>
    </motion.li>
  );
}
