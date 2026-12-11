'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Package, StickyNote } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Order, type OrderDetail } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { DataTable, DateText, FilterBar, LoadMore, Modal, Money, Notice, PortalPage, SearchInput, SelectFilter, StatusBadge, TextArea, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #7 — orders: every paid checkout becomes one. Look one up by your own
 * reference, see what was bought, mark it fulfilled (or cancelled), and keep
 * notes for the team. A refund is made on the payment, linked from the order.
 *
 * The order opens in a dialog over the list, addressed by `?o=<id>` so a link
 * to it can be shared and the back button closes it.
 */
export default function OrdersPage() {
  return (
    <Suspense fallback={<RowSkeleton rows={5} />}>
      <Orders />
    </Suspense>
  );
}

function Orders() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const { id, mode } = useM();
  const [search, setSearch] = useState('');
  const [fulfillment, setFulfillment] = useState('');
  const open = params.get('o');
  const list = usePaged<Order>((cursor) => merchantApi.orders(id!, mode, { limit: 25, cursor, search, fulfillment }), [id, mode, search, fulfillment]);

  const columns: Array<Column<Order>> = [
    { key: 'ref', header: t('m.common.reference'), cell: (o) => <bdi>{o.reference ?? t('m.orders.noRef')}</bdi> },
    { key: 'amount', header: t('m.common.amount'), cell: (o) => <Money value={o.amount} asset={o.asset} strong /> },
    { key: 'items', header: t('m.orders.items'), cell: (o) => (o.lineItems.length === 0 ? '—' : t('m.orders.itemCount', { count: o.lineItems.reduce((s, i) => s + i.quantity, 0) })), hideBelow: 'sm' },
    { key: 'status', header: t('m.orders.fulfilment'), cell: (o) => <StatusBadge status={o.fulfillmentStatus} /> },
    { key: 'notes', header: t('m.orders.notes'), cell: (o) => (o.notes.length ? <span className="inline-flex items-center gap-1 text-muted"><StickyNote className="h-3.5 w-3.5" aria-hidden />{o.notes.length}</span> : '—'), hideBelow: 'md' },
    { key: 'date', header: t('m.common.date'), cell: (o) => <DateText iso={o.createdAt} time />, align: 'end' },
  ];

  return (
    <PortalPage title={t('m.orders.title')} description={t('m.orders.subtitle')} perm="payments:read">
      <FilterBar>
        <SearchInput label={t('m.common.search')} placeholder={t('m.orders.searchHint')} value={search} onChange={setSearch} />
        <SelectFilter
          label={t('m.orders.fulfilment')}
          value={fulfillment}
          onChange={setFulfillment}
          options={[{ value: '', label: t('m.common.all') }, ...['unfulfilled', 'fulfilled', 'canceled'].map((s) => ({ value: s, label: t(`m.status.${s}` as MessageKey) }))]}
        />
      </FilterBar>
      <DataTable
        caption={t('m.orders.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(o) => o.id}
        href={(o) => `/m/orders?o=${o.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Package} title={search || fulfillment ? t('m.payments.noMatch') : t('m.orders.none')} body={t('m.orders.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      <OrderDialog orderId={open} onClose={() => router.push('/m/orders')} onChanged={() => void list.reload()} />
    </PortalPage>
  );
}

function OrderDialog({ orderId, onClose, onChanged }: { orderId: string | null; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode, can } = useM();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOrder(null);
    setLoadError(null);
    setError(null);
    setNote('');
    if (!orderId || !id) return;
    let live = true;
    merchantApi
      .order(id, mode, orderId)
      .then((o) => live && setOrder(o))
      .catch((e: unknown) => live && setLoadError(errorText(e)));
    return () => {
      live = false;
    };
  }, [orderId, id, mode, errorText]);

  async function act(key: string, fn: () => Promise<OrderDetail>) {
    setBusy(key);
    setError(null);
    try {
      setOrder(await fn());
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const write = can('orders:write');
  return (
    <Modal open={orderId !== null} onClose={onClose} busy={busy !== null} wide title={order ? t('m.orders.dialogTitle', { ref: order.reference ?? t('m.orders.noRef') }) : t('m.orders.title')}>
      {loadError ? (
        <Notice tone="danger">{loadError}</Notice>
      ) : !order ? (
        <RowSkeleton rows={4} />
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-3">
            <Money value={order.amount} asset={order.asset} strong className="text-xl" />
            <StatusBadge status={order.fulfillmentStatus} />
            <StatusBadge status={order.payment.status} />
            <DateText iso={order.createdAt} time className="text-sm text-muted" />
          </div>
          {order.lineItems.length > 0 && (
            <table className="w-full text-sm">
              <caption className="sr-only">{t('m.orders.items')}</caption>
              <thead>
                <tr className="text-xs uppercase tracking-wider text-muted">
                  <th scope="col" className="py-1 text-start">{t('m.orders.item')}</th>
                  <th scope="col" className="py-1 text-end">{t('m.orders.qty')}</th>
                  <th scope="col" className="py-1 text-end">{t('m.common.amount')}</th>
                </tr>
              </thead>
              <tbody>
                {order.lineItems.map((i, n) => (
                  <tr key={n} className="border-t border-border">
                    <td className="py-2"><bdi>{i.name}</bdi></td>
                    <td className="py-2 text-end tabular-nums"><bdi dir="ltr">{i.quantity} × {i.unitAmount}</bdi></td>
                    <td className="py-2 text-end"><Money value={i.amount} asset={order.asset} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="flex flex-wrap gap-3 text-sm">
            <Link href={`/m/payments/${order.paymentId}`} className="font-medium text-primary hover:underline">{t('m.orders.openPayment')}</Link>
            {order.customer && <span className="text-muted">{t('m.common.customer')}: <bdi>{order.customer.name ?? order.customer.email ?? '—'}</bdi></span>}
            {order.refunds.length > 0 && <span className="text-muted">{t('m.orders.refunded', { count: order.refunds.length })}</span>}
          </div>
          {write && (
            <fieldset>
              <legend className="mb-2 text-sm font-medium">{t('m.orders.setFulfilment')}</legend>
              <div className="flex flex-wrap gap-2">
                {(['fulfilled', 'unfulfilled', 'canceled'] as const).map((s) => (
                  <Button
                    key={s}
                    size="sm"
                    variant={order.fulfillmentStatus === s ? 'primary' : 'outline'}
                    aria-pressed={order.fulfillmentStatus === s}
                    disabled={busy !== null || order.fulfillmentStatus === s}
                    loading={busy === s}
                    onClick={() => void act(s, () => merchantApi.fulfil(id!, mode, order.id, { status: s }))}
                  >
                    {t(`m.orders.mark.${s}` as MessageKey)}
                  </Button>
                ))}
              </div>
            </fieldset>
          )}
          <section aria-labelledby="order-notes">
            <h3 id="order-notes" className="mb-2 text-sm font-medium">{t('m.orders.notes')}</h3>
            {order.notes.length === 0 ? (
              <p className="text-sm text-muted">{t('m.orders.noNotes')}</p>
            ) : (
              <ol className="space-y-2">
                {order.notes.map((n, i) => (
                  <li key={i} className="rounded-lg bg-surface-2/60 px-3 py-2 text-sm">
                    <p><bdi>{n.text}</bdi></p>
                    <p className="mt-0.5 text-xs text-muted"><DateText iso={n.at} time /></p>
                  </li>
                ))}
              </ol>
            )}
            {write && (
              <form
                className="mt-3 space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!note.trim()) return;
                  void act('note', () => merchantApi.orderNote(id!, mode, order.id, { text: note.trim() })).then(() => setNote(''));
                }}
              >
                <TextArea label={t('m.orders.addNote')} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={2} />
                <Button type="submit" size="sm" variant="outline" loading={busy === 'note'} disabled={!note.trim() || busy !== null}>
                  {t('m.orders.saveNote')}
                </Button>
              </form>
            )}
          </section>
          {error && <Notice tone="danger">{error}</Notice>}
        </div>
      )}
    </Modal>
  );
}
