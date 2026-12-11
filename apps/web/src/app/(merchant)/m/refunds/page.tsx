'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Undo2 } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Payment, type Refund } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/pay/shared';
import { RefundDialog } from '@/components/merchant/refund-dialog';
import { DataTable, DateText, LoadMore, Modal, Money, Mono, Notice, PortalPage, SearchInput, SelectFilter, StatusBadge, shortId, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #8 — refunds: the history, and issuing one. Issuing starts from the
 * payment, found by its reference, description, id or card digits, because a
 * refund is always of a payment — and the payment knows how much is left.
 */
export default function RefundsPage() {
  const t = useT();
  const { id, mode, can } = useM();
  const [status, setStatus] = useState('');
  const [picking, setPicking] = useState(false);
  const [payment, setPayment] = useState<Payment | null>(null);
  const [done, setDone] = useState<Refund | null>(null);
  const list = usePaged<Refund>((cursor) => merchantApi.refunds(id!, mode, { limit: 25, cursor, status }), [id, mode, status]);

  const columns: Array<Column<Refund>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (r) => <Money value={r.amount} asset={r.asset} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (r) => <StatusBadge status={r.status} /> },
    { key: 'payment', header: t('m.refunds.payment'), cell: (r) => <Link href={`/m/payments/${r.paymentId}`} className="text-primary hover:underline"><Mono>{shortId(r.paymentId)}</Mono></Link> },
    { key: 'fee', header: t('m.refund.feeBack'), cell: (r) => <Money value={r.feeReturned} asset={r.asset} />, hideBelow: 'md' },
    { key: 'reason', header: t('m.refund.reason'), cell: (r) => <bdi className="line-clamp-1">{r.reason ?? '—'}</bdi>, hideBelow: 'lg' },
    { key: 'date', header: t('m.common.date'), cell: (r) => <DateText iso={r.createdAt} time />, align: 'end' },
  ];

  return (
    <PortalPage
      title={t('m.refunds.title')}
      description={t('m.refunds.subtitle')}
      perm="payments:read"
      actions={
        can('payments:refund') && (
          <Button size="sm" onClick={() => setPicking(true)}>
            <Undo2 className="h-4 w-4" aria-hidden />
            {t('m.refunds.issue')}
          </Button>
        )
      }
    >
      {done && <Notice tone="success" title={t('m.refund.done', { amount: done.amount, asset: done.asset })}>{t('m.refund.doneBody')}</Notice>}
      <SelectFilter
        label={t('m.common.status')}
        value={status}
        onChange={setStatus}
        options={[{ value: '', label: t('m.common.all') }, ...['succeeded', 'processing', 'failed'].map((s) => ({ value: s, label: t(`m.status.${s}` as MessageKey) }))]}
      />
      <DataTable
        caption={t('m.refunds.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(r) => r.id}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Undo2} title={t('m.refunds.none')} body={t('m.refunds.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      <PaymentPicker
        open={picking}
        onClose={() => setPicking(false)}
        onPick={(p) => {
          setPicking(false);
          setPayment(p);
        }}
      />
      <RefundDialog
        payment={payment}
        open={payment !== null}
        onClose={() => setPayment(null)}
        onDone={(r) => {
          setDone(r);
          setPayment(null);
          void list.reload();
        }}
      />
    </PortalPage>
  );
}

function PaymentPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (p: Payment) => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<Payment[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function find(q: string) {
    setSearch(q);
    if (!q) {
      setFound(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const page = await merchantApi.payments(id!, mode, { search: q, status: 'succeeded', limit: 10 });
      setFound(page.data.filter((p) => Number(p.refundable) > 0));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={t('m.refunds.pickTitle')} description={t('m.refunds.pickBody')} wide>
      <SearchInput label={t('m.common.search')} placeholder={t('m.payments.searchHint')} value={search} onChange={(v) => void find(v)} />
      {error && <Notice tone="danger">{error}</Notice>}
      {busy ? (
        <p className="text-sm text-muted" role="status">{t('state.loading')}</p>
      ) : found === null ? null : found.length === 0 ? (
        <p className="text-sm text-muted">{t('m.refunds.pickNone')}</p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {found.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => onPick(p)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-start hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary">
                <span className="min-w-0">
                  <span className="block font-medium"><bdi>{p.orderReference ?? p.description ?? shortId(p.id)}</bdi></span>
                  <span className="block text-xs text-muted"><DateText iso={p.createdAt} time /> · {t('m.refund.left')} {p.refundable} {p.asset}</span>
                </span>
                <Money value={p.amount} asset={p.asset} strong />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
