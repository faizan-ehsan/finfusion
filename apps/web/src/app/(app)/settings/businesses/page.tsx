'use client';

import { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import Link from 'next/link';
import { ArrowRight, CreditCard, Repeat, Store, Wallet } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { checkout, checkoutErrorText, type SavedWithBusiness } from '@/lib/checkout';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState, ErrorState, RowSkeleton, formatDateTime } from '@/components/pay/shared';

/**
 * Settings → Saved with businesses (M06).
 *
 * Every business the customer has let charge them without them present — a
 * subscription, an account top-up — and a way to stop each one at once. The
 * notification a merchant-initiated charge sends ("charged you … using the
 * payment method you saved") points here, so this page is the other half of
 * that sentence: seeing a charge you did not expect and being able to end it
 * are one tap apart.
 */
export default function SavedWithBusinessesPage() {
  const t = useT();
  const [rows, setRows] = useState<SavedWithBusiness[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState<SavedWithBusiness | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await checkout.mandates());
    } catch (e) {
      setError(checkoutErrorText(t, e));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function stop() {
    if (!stopping) return;
    try {
      const updated = await checkout.revokeMandate(stopping.id);
      setRows((prev) => prev?.map((r) => (r.id === updated.id ? { ...r, ...updated, merchant: r.merchant } : r)) ?? null);
    } catch (e) {
      setError(checkoutErrorText(t, e));
    } finally {
      setStopping(null);
    }
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('checkout.mandatesTitle')} />
      {rows?.length !== 0 && <p className="-mt-2 mb-6 text-sm text-muted">{t('checkout.mandatesBody')}</p>}

      {error && <ErrorState message={error} onRetry={() => void load()} />}
      {!rows && !error && <RowSkeleton rows={3} />}
      {rows && rows.length === 0 && <EmptyState icon={Store} title={t('checkout.mandatesEmpty')} body={t('checkout.mandatesBody')} />}

      <ul className="space-y-3">
        {rows?.map((m, i) => (
          <motion.li
            key={m.id}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.04 }}
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface px-4 py-3"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">
                {m.method === 'wallet' ? <Wallet className="h-5 w-5" aria-hidden /> : <CreditCard className="h-5 w-5" aria-hidden />}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{m.merchant.name}</p>
                <p className="text-xs text-muted">
                  {m.method === 'wallet' ? t('checkout.mandateWallet') : t('checkout.mandateCard', { last4: m.card?.last4 ?? '????' })}
                  {' · '}
                  {t('checkout.mandateSince', { date: formatDateTime(m.createdAt) })}
                </p>
              </div>
            </div>
            {m.status === 'active' ? (
              <Button variant="outline" size="sm" onClick={() => setStopping(m)}>
                {t('checkout.mandateStop')}
              </Button>
            ) : (
              <span className="shrink-0 rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-xs font-medium text-muted">
                {t('checkout.mandateStopped')}
              </span>
            )}
          </motion.li>
        ))}
      </ul>

      <Link
        href="/settings/subscriptions"
        className="mt-10 flex items-center justify-between gap-3 rounded-xl border border-dashed border-border px-4 py-3 text-sm text-muted transition-colors hover:bg-surface-2 hover:text-text"
      >
        <span className="flex items-center gap-2">
          <Repeat className="h-4 w-4" aria-hidden />
          {t('c.subs.fromSaved')}
        </span>
        <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
      </Link>

      <ConfirmDialog
        open={stopping !== null}
        tone="danger"
        title={t('checkout.mandateStopTitle', { name: stopping?.merchant.name ?? '' })}
        description={t('checkout.mandateStopBody', { name: stopping?.merchant.name ?? '' })}
        confirmLabel={t('checkout.mandateStop')}
        cancelLabel={t('action.cancel')}
        onConfirm={stop}
        onCancel={() => setStopping(null)}
      />
    </div>
  );
}
