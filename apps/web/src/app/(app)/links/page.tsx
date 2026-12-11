'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Link2, Plus } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import {
  Amount,
  EmptyState,
  ErrorState,
  RowSkeleton,
  StatusPill,
  formatRelative,
} from '@/components/pay/shared';
import { payments, newIdempotencyKey, type PaymentLink } from '@/lib/payments';
import { pk, useLinks, usePaymentAction } from '@/lib/use-payments';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/links` — create and manage payment links (web screen 29).
 *
 * ## Why the amount is optional
 *
 * A fixed-amount link is an invoice; an open one is a tip jar. They are the same
 * object with and without that field, so the form offers one toggle rather than
 * two screens.
 */
export default function LinksPage() {
  const t = useT();
  const [links, setLinks] = useState<PaymentLink[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);

  const [amount, setAmount] = useState('');
  const [openAmount, setOpenAmount] = useState(false);
  const [reusable, setReusable] = useState(false);
  const [title, setTitle] = useState('');

  const { links: fetched, error: queryError } = useLinks();
  const { run } = usePaymentAction();

  useEffect(() => {
    if (fetched) setLinks(fetched);
    if (queryError) setError(queryError);
  }, [fetched, queryError]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      // Through `run` so the list refreshes from the cache rather than each
      // caller remembering which queries a new link makes stale.
      await run(
        () =>
          payments.createLink(
            {
              asset: 'USD',
              amount: openAmount ? undefined : amount,
              reusable,
              title: title || undefined,
            },
            newIdempotencyKey('link'),
          ),
        [pk.links],
      );
      setCreating(false);
      setAmount('');
      setTitle('');
    } catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : t('p.lk.failed'));
    } finally {
      setBusy(false);
    }
  };

  const valid = openAmount || (/^\d+(\.\d{1,2})?$/.test(amount) && Number(amount) > 0);

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('p.lk.title')} />

      {!creating && (
        <Button block className="mb-6" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4" aria-hidden /> {t('p.lk.new')}
        </Button>
      )}

      {creating && (
        <div className="mb-6 animate-fade-up space-y-4 rounded-xl border border-border bg-surface p-5">
          <h2 className="font-display text-lg font-semibold">{t('p.lk.newH')}</h2>

          <label className="flex items-center gap-3 rounded-lg border border-border p-3">
            <input
              type="checkbox"
              checked={openAmount}
              onChange={(e) => setOpenAmount(e.target.checked)}
              className="h-4 w-4 accent-[var(--color-primary)]"
            />
            <span className="text-sm">
              {t('p.lk.open')}
              <span className="block text-xs text-muted">{t('p.lk.openHint')}</span>
            </span>
          </label>

          {!openAmount && (
            <div>
              <label htmlFor="link-amount" className="mb-2 block text-sm font-medium">
                {t('p.lk.amount')}
              </label>
              <div className="relative">
                <input
                  id="link-amount"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                  placeholder="0.00"
                  dir="ltr"
                  className="h-12 w-full rounded-md border border-border bg-bg px-4 pe-16 tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                />
                <span className="pointer-events-none absolute end-4 top-1/2 -translate-y-1/2 text-sm font-semibold text-muted">
                  USD
                </span>
              </div>
            </div>
          )}

          <div>
            <label htmlFor="link-title" className="mb-2 block text-sm font-medium">
              {t('p.lk.for')} <span className="font-normal text-muted">{t('p.send.optional')}</span>
            </label>
            <input
              id="link-title"
              value={title}
              maxLength={80}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('p.lk.forPh')}
              className="h-12 w-full rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
          </div>

          <label className="flex items-center gap-3 rounded-lg border border-border p-3">
            <input
              type="checkbox"
              checked={reusable}
              onChange={(e) => setReusable(e.target.checked)}
              className="h-4 w-4 accent-[var(--color-primary)]"
            />
            <span className="text-sm">
              {t('p.lk.reusable')}
              <span className="block text-xs text-muted">{t('p.lk.reusableHint')}</span>
            </span>
          </label>

          {error && <ErrorState message={error} />}

          <div className="flex gap-3">
            <Button variant="outline" block onClick={() => setCreating(false)}>
              {t('p.lk.cancel')}
            </Button>
            <Button block loading={busy} disabled={!valid} onClick={() => void create()}>
              {t('p.lk.create')}
            </Button>
          </div>
        </div>
      )}

      {links === null && <RowSkeleton rows={4} />}
      {links?.length === 0 && !creating && (
        <EmptyState
          icon={Link2}
          title={t('p.lk.none')}
          body={t('p.lk.noneBody')}
          action={<Button onClick={() => setCreating(true)}>{t('p.lk.createOne')}</Button>}
        />
      )}

      {links && links.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {links.map((l) => (
            <li key={l.linkId}>
              <Link
                href={`/links/${l.linkId}`}
                className="flex items-center gap-3 p-4 transition-colors hover:bg-surface-2"
              >
                <span
                  className={cn(
                    'grid h-10 w-10 shrink-0 place-items-center rounded-full',
                    l.status === 'active' ? 'bg-primary/12 text-primary' : 'bg-surface-2 text-muted',
                  )}
                >
                  <Link2 className="h-5 w-5" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">
                    {l.title ?? (l.amount ? `${l.amount} ${l.asset}` : t('p.lk.openAmount'))}
                  </p>
                  <p className="truncate text-sm text-muted">
                    {l.reusable ? t('p.lk.reusable') : t('p.lk.oneTime')} ·{' '}
                    {l.paidCount === 1 ? t('p.lk.payments1') : t('p.lk.paymentsN', { count: l.paidCount })} ·{' '}
                    {formatRelative(l.createdAt)}
                  </p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  {Number(l.paidTotal) > 0 && (
                    <Amount value={l.paidTotal} asset={l.asset} size="sm" direction="in" />
                  )}
                  <StatusPill status={l.status} />
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
