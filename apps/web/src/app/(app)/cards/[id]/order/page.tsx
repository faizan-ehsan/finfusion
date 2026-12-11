'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { Truck } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ErrorState, RowSkeleton } from '@/components/pay/shared';
import { DeliveryTracker } from '@/components/cards/three-ds';
import { useCard, useOrderCard } from '@/lib/use-cards';
import { useT } from '@/lib/i18n';

/**
 * `/cards/[id]/order` — order the plastic and watch it arrive (web screen 52).
 *
 * ## The form and the tracker are the same screen
 *
 * Before an order exists this is an address form; afterwards it is a timeline.
 * Splitting them into two routes would mean a redirect the moment the order is
 * placed and a dead URL for anyone who bookmarks the form — and "where is my
 * card" is the question this page exists to answer, which is asked repeatedly
 * and never at the same URL as the one that asked for it.
 */
export default function OrderCardPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const { detail, isLoading, error, refetch } = useCard(id);
  const order = useOrderCard(id);

  const [form, setForm] = useState({
    recipientName: '',
    line1: '',
    line2: '',
    city: '',
    postcode: '',
    country: 'PK',
  });

  if (isLoading) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <RowSkeleton rows={4} />
      </div>
    );
  }
  if (error || !detail) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <ErrorState message={error ?? t('p.x.cardNotFound')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const existing = detail.physicalOrder;

  if (existing) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('cards.orderPlaced')} back={`/cards/${id}`} />
        <DeliveryTracker
          status={existing.status}
          trackingRef={existing.trackingRef}
          address={existing.address}
        />
      </div>
    );
  }

  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const complete =
    form.recipientName.trim().length >= 2 &&
    form.line1.trim().length >= 3 &&
    form.city.trim().length >= 2 &&
    form.postcode.trim().length >= 3;

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('cards.orderTitle')} back={`/cards/${id}`} />
      <p className="mb-6 text-sm text-muted">{t('cards.orderPhysicalBody')}</p>

      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          order.mutate({
            recipientName: form.recipientName.trim(),
            line1: form.line1.trim(),
            ...(form.line2.trim() ? { line2: form.line2.trim() } : {}),
            city: form.city.trim(),
            postcode: form.postcode.trim(),
            country: form.country.toUpperCase(),
          });
        }}
      >
        <Field
          label={t('cards.recipientName')}
          value={form.recipientName}
          onChange={set('recipientName')}
          autoComplete="name"
          required
        />
        <Field
          label={t('cards.addressLine1')}
          value={form.line1}
          onChange={set('line1')}
          autoComplete="address-line1"
          required
        />
        <Field
          label={t('cards.addressLine2')}
          value={form.line2}
          onChange={set('line2')}
          autoComplete="address-line2"
        />
        <div className="grid grid-cols-2 gap-4">
          <Field
            label={t('cards.city')}
            value={form.city}
            onChange={set('city')}
            autoComplete="address-level2"
            required
          />
          <Field
            label={t('cards.postcode')}
            value={form.postcode}
            onChange={set('postcode')}
            autoComplete="postal-code"
            required
          />
        </div>
        <Field
          label={t('cards.country')}
          value={form.country}
          onChange={(e) => setForm((f) => ({ ...f, country: e.target.value.toUpperCase().slice(0, 2) }))}
          autoComplete="country"
          maxLength={2}
          required
        />

        {order.error && <ErrorState message={order.error.message} />}

        <Button type="submit" block size="lg" loading={order.isPending} disabled={!complete}>
          <Truck className="h-4 w-4" aria-hidden /> {t('cards.placeOrder')}
        </Button>
      </form>
    </div>
  );
}
