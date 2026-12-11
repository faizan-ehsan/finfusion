'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { BadgeCheck, CreditCard, UserPlus, Users, Wallet } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Customer, type Mandate, type Payment } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { DataTable, DateText, LoadMore, Modal, Money, Mono, Notice, PortalPage, SearchInput, StatusBadge, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #9 — customers: everyone who paid, or whom the business added, with
 * their profile, the payment methods they let the business keep (and stopping
 * one), and their payment history. A customer opens over the list, addressed by
 * `?c=<id>`, which is also where a payment's "open customer" link lands.
 */
export default function CustomersPage() {
  return (
    <Suspense fallback={<RowSkeleton rows={5} />}>
      <Customers />
    </Suspense>
  );
}

function Customers() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const { id, mode, can } = useM();
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const list = usePaged<Customer>((cursor) => merchantApi.customers(id!, mode, { limit: 25, cursor, search }), [id, mode, search]);
  const open = params.get('c');

  const columns: Array<Column<Customer>> = [
    {
      key: 'name',
      header: t('m.common.name'),
      cell: (c) => (
        <span className="inline-flex items-center gap-1.5">
          <bdi>{c.name ?? c.email ?? t('m.customers.unnamed')}</bdi>
          {c.finfusionAccount && <BadgeCheck className="h-4 w-4 text-primary" aria-label={t('m.customers.finfusion')} />}
        </span>
      ),
    },
    { key: 'email', header: t('m.common.email'), cell: (c) => (c.email ? <bdi dir="ltr">{c.email}</bdi> : '—'), hideBelow: 'sm' },
    { key: 'phone', header: t('m.common.phone'), cell: (c) => (c.phone ? <bdi dir="ltr">{c.phone}</bdi> : '—'), hideBelow: 'md' },
    { key: 'ref', header: t('m.customers.yourRef'), cell: (c) => (c.externalRef ? <Mono>{c.externalRef}</Mono> : '—'), hideBelow: 'lg' },
    { key: 'since', header: t('m.customers.since'), cell: (c) => <DateText iso={c.createdAt} />, align: 'end' },
  ];

  return (
    <PortalPage
      title={t('m.customers.title')}
      description={t('m.customers.subtitle')}
      perm="customers:read"
      actions={
        can('customers:write') && (
          <Button size="sm" onClick={() => setAdding(true)}>
            <UserPlus className="h-4 w-4" aria-hidden />
            {t('m.customers.add')}
          </Button>
        )
      }
    >
      <SearchInput label={t('m.common.search')} placeholder={t('m.customers.searchHint')} value={search} onChange={setSearch} />
      <DataTable
        caption={t('m.customers.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(c) => c.id}
        href={(c) => `/m/customers?c=${c.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Users} title={search ? t('m.payments.noMatch') : t('m.customers.none')} body={t('m.customers.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      <CustomerForm
        open={adding}
        onClose={() => setAdding(false)}
        onSaved={(c) => {
          setAdding(false);
          void list.reload();
          router.push(`/m/customers?c=${c.id}`);
        }}
      />
      <CustomerDialog customerId={open} onClose={() => router.push('/m/customers')} onChanged={() => void list.reload()} />
    </PortalPage>
  );
}

function CustomerForm({ open, onClose, onSaved, customer }: { open: boolean; onClose: () => void; onSaved: (c: Customer) => void; customer?: Customer }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const [form, setForm] = useState({ name: '', email: '', phone: '', externalRef: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setForm({ name: customer?.name ?? '', email: customer?.email ?? '', phone: customer?.phone ?? '', externalRef: customer?.externalRef ?? '' });
    setError(null);
  }, [open, customer]);
  const empty = !form.name.trim() && !form.email.trim() && !form.phone.trim();

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (empty) return;
    setBusy(true);
    setError(null);
    try {
      const body = { name: form.name.trim() || undefined, email: form.email.trim() || undefined, phone: form.phone.trim() || undefined, externalRef: form.externalRef.trim() || undefined };
      const saved = customer ? await merchantApi.updateCustomer(id!, mode, customer.id, body) : await merchantApi.createCustomer(id!, mode, body);
      onSaved(saved);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} busy={busy} title={customer ? t('m.customers.edit') : t('m.customers.add')} description={t('m.customers.formBody')}>
      <form id="customer-form" onSubmit={(e) => void save(e)} className="space-y-3">
        <Field label={t('m.common.name')} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} maxLength={120} autoComplete="off" />
        <Field label={t('m.common.email')} type="email" dir="ltr" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} maxLength={254} autoComplete="off" />
        <Field label={t('m.common.phone')} type="tel" dir="ltr" value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} maxLength={20} autoComplete="off" />
        <Field label={t('m.customers.yourRef')} dir="ltr" value={form.externalRef} onChange={(e) => setForm((f) => ({ ...f, externalRef: e.target.value }))} maxLength={100} hint={t('m.customers.yourRefHint')} />
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button type="submit" loading={busy} disabled={empty}>
            {customer ? t('m.common.save') : t('m.customers.add')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function CustomerDialog({ customerId, onClose, onChanged }: { customerId: string | null; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode, can } = useM();
  const [customer, setCustomer] = useState<(Customer & { mandates: Mandate[] }) | null>(null);
  const [payments, setPayments] = useState<Payment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setCustomer(null);
    setPayments(null);
    setError(null);
    if (!customerId || !id) return;
    let live = true;
    Promise.all([merchantApi.customer(id, mode, customerId), can('payments:read') ? merchantApi.payments(id, mode, { customerId, limit: 10 }) : Promise.resolve(null)])
      .then(([c, p]) => {
        if (!live) return;
        setCustomer(c);
        setPayments(p?.data ?? []);
      })
      .catch((e: unknown) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [customerId, id, mode, can, errorText]);

  async function revoke(m: Mandate) {
    if (!customer) return;
    setBusy(m.id);
    try {
      const next = await merchantApi.revokeMandate(id!, mode, m.id);
      setCustomer({ ...customer, mandates: customer.mandates.map((x) => (x.id === next.id ? next : x)) });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const paymentColumns: Array<Column<Payment>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (p) => <Money value={p.amount} asset={p.asset} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (p) => <StatusBadge status={p.status} /> },
    { key: 'date', header: t('m.common.date'), cell: (p) => <DateText iso={p.createdAt} />, align: 'end' },
  ];

  return (
    <>
      <Modal open={customerId !== null && !editing} onClose={onClose} wide title={customer ? (customer.name ?? customer.email ?? t('m.customers.unnamed')) : t('m.customers.title')}>
        {error ? (
          <Notice tone="danger">{error}</Notice>
        ) : !customer ? (
          <RowSkeleton rows={4} />
        ) : (
          <div className="space-y-5">
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-muted">{t('m.common.email')}</dt>
                <dd>{customer.email ? <bdi dir="ltr">{customer.email}</bdi> : '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">{t('m.common.phone')}</dt>
                <dd>{customer.phone ? <bdi dir="ltr">{customer.phone}</bdi> : '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">{t('m.customers.yourRef')}</dt>
                <dd>{customer.externalRef ? <Mono>{customer.externalRef}</Mono> : '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">{t('m.customers.finfusion')}</dt>
                <dd>{customer.finfusionAccount ? t('m.common.yes') : t('m.common.no')}</dd>
              </div>
            </dl>
            {can('customers:write') && (
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                {t('m.customers.edit')}
              </Button>
            )}
            <section aria-labelledby="saved-methods">
              <h3 id="saved-methods" className="mb-2 text-sm font-medium">{t('m.customers.saved')}</h3>
              {customer.mandates.length === 0 ? (
                <p className="text-sm text-muted">{t('m.customers.noSaved')}</p>
              ) : (
                <ul className="space-y-2">
                  {customer.mandates.map((md) => (
                    <li key={md.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-3 py-2 text-sm">
                      <span className="flex items-center gap-2">
                        {md.method === 'card' ? <CreditCard className="h-4 w-4 text-muted" aria-hidden /> : <Wallet className="h-4 w-4 text-muted" aria-hidden />}
                        {md.card ? <span>{(md.card.scheme ?? '').toUpperCase()} <Mono>•••• {md.card.last4}</Mono></span> : t(`m.method.${md.method}` as MessageKey)}
                        <StatusBadge status={md.status} />
                        <span className="text-xs text-muted">{t('m.customers.savedOn')} <DateText iso={md.createdAt} /></span>
                      </span>
                      {md.status === 'active' && can('customers:write') && (
                        <Button size="sm" variant="ghost" loading={busy === md.id} disabled={busy !== null} onClick={() => void revoke(md)}>
                          {t('m.customers.stop')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {payments && (
              <section aria-labelledby="customer-history">
                <div className="mb-2 flex items-center justify-between">
                  <h3 id="customer-history" className="text-sm font-medium">{t('m.customers.history')}</h3>
                </div>
                <DataTable caption={t('m.customers.history')} columns={paymentColumns} rows={payments} rowKey={(p) => p.id} href={(p) => `/m/payments/${p.id}`} empty={<p className="text-sm text-muted">{t('m.customers.noHistory')}</p>} />
                {payments.length === 10 && (
                  <Link href={`/m/payments?customer=${customer.id}`} className="mt-2 inline-block text-sm text-primary hover:underline">
                    {t('action.viewAll')}
                  </Link>
                )}
              </section>
            )}
          </div>
        )}
      </Modal>
      {customer && (
        <CustomerForm
          open={editing}
          customer={customer}
          onClose={() => setEditing(false)}
          onSaved={(c) => {
            setCustomer({ ...customer, ...c });
            setEditing(false);
            onChanged();
          }}
        />
      )}
    </>
  );
}
