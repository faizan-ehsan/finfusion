'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plus, Repeat, TrendingUp, Users } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Subscription, type SubscriptionStatus } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState } from '@/components/pay/shared';
import { DataTable, DateText, FilterBar, Kpi, KpiGrid, LinkButton, LoadMore, Modal, Money, Notice, PortalPage, SearchInput, SelectField, SelectFilter, StatusBadge, Tabs, usePaged, useErrorText, type Column } from '@/components/merchant/ui';
import { CustomerPicker, customerBody, customerReady, type CustomerChoice } from '@/components/merchant/invoice-editor';
import { useCadence } from '@/components/merchant/subscriptions';

/**
 * Screen #20 — subscribers: recurring revenue, who is paying, who is in a free
 * trial, who is behind (and how far into the retries), and every subscription
 * with its next charge. "New subscription" signs a customer up: with a method
 * they already saved it starts at once; otherwise they get a link to accept it.
 */

const VIEWS = ['all', 'active', 'trialing', 'past_due', 'incomplete', 'canceled'] as const;
type View = (typeof VIEWS)[number];

export default function SubscriptionsPage() {
  const t = useT();
  const router = useRouter();
  const cadence = useCadence();
  const { id, mode, can } = useM();
  const [view, setView] = useState<View>('all');
  const [planId, setPlanId] = useState('');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const summary = useMQ(['subscriptions-summary'], (m, md) => merchantApi.subscriptionSummary(m, md));
  const plans = useMQ(['plans', 'all'], (m, md) => merchantApi.plans(m, md, { limit: 100 }));
  const list = usePaged<Subscription>(
    (cursor) => merchantApi.subscriptions(id!, mode, { limit: 25, cursor, status: view === 'all' ? undefined : view, planId: planId || undefined, search: search || undefined }),
    [id, mode, view, planId, search],
  );
  const counts = summary.data?.counts;

  const columns: Array<Column<Subscription>> = [
    { key: 'customer', header: t('m.common.customer'), cell: (s) => <bdi className="line-clamp-1">{s.customer?.name ?? s.customer?.email ?? t('m.customers.unnamed')}</bdi> },
    {
      key: 'plan',
      header: t('m.subs.plan'),
      cell: (s) => (
        <span>
          <bdi>{s.plan.name}</bdi>
          {s.quantity > 1 && <span className="text-muted"> × {s.quantity}</span>}
          <span className="block text-xs text-muted">{cadence(s.plan.interval, s.plan.intervalCount)}</span>
        </span>
      ),
    },
    { key: 'amount', header: t('m.common.amount'), cell: (s) => <Money value={s.amount} asset={s.asset} strong />, hideBelow: 'sm' },
    {
      key: 'status',
      header: t('m.common.status'),
      cell: (s) => (
        <span className="inline-flex flex-wrap gap-1">
          <StatusBadge status={s.status} />
          {s.cancelAtPeriodEnd && s.status !== 'canceled' && <StatusBadge status="ending" />}
        </span>
      ),
    },
    {
      key: 'next',
      header: t('m.subs.next'),
      cell: (s) =>
        s.dunning ? (
          <span className="text-warning">{s.dunning.nextRetryAt ? t('m.subs.retryOn', { n: s.dunning.attempts + 1 }) : t('m.subs.noMoreRetries')} </span>
        ) : s.upcoming ? (
          <DateText iso={s.upcoming.at} />
        ) : (
          <span className="text-muted">—</span>
        ),
      hideBelow: 'md',
    },
    { key: 'since', header: t('m.subs.since'), cell: (s) => <DateText iso={s.startedAt ?? s.createdAt} />, align: 'end', hideBelow: 'lg' },
  ];

  return (
    <PortalPage
      title={t('m.subs.title')}
      description={t('m.subs.subtitle')}
      perm="subscriptions:read"
      actions={
        <>
          <LinkButton href="/m/subscriptions/dunning" variant="outline">
            {t('m.nav.dunning')}
          </LinkButton>
          {can('subscriptions:write') && (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" aria-hidden />
              {t('m.subs.new')}
            </Button>
          )}
        </>
      }
    >
      {(summary.data?.data ?? []).map((s) => (
        <section key={s.asset} aria-label={t('m.subs.summaryIn', { asset: s.asset })}>
          <KpiGrid>
            <Kpi label={t('m.subs.mrr')} icon={TrendingUp} value={<Money value={s.mrr} asset={s.asset} strong />} hint={t('m.subs.mrrHint')} />
            <Kpi label={t('m.subs.paying')} icon={Users} tone="success" value={<span className="tabular-nums">{s.active}</span>} hint={t('m.subs.inTrial', { count: s.trialing })} />
            <Kpi
              label={t('m.subs.atRisk')}
              icon={AlertTriangle}
              tone={s.pastDue > 0 ? 'warning' : 'default'}
              value={<Money value={s.atRisk.amount} asset={s.asset} strong />}
              hint={t('m.subs.pastDueCount', { count: s.pastDue })}
            />
            <Kpi label={t('m.subs.last30')} icon={Repeat} value={<span className="tabular-nums">+{s.last30Days.started} / −{s.last30Days.ended}</span>} hint={t('m.subs.last30Hint', { unpaid: s.last30Days.endedUnpaid })} />
          </KpiGrid>
        </section>
      ))}
      <Tabs label={t('m.subs.filter')} value={view} onChange={setView} tabs={VIEWS.map((v) => ({ id: v, label: t(`m.subs.view.${v}` as MessageKey), count: v === 'all' || !counts ? undefined : counts[v as SubscriptionStatus] }))} />
      <FilterBar>
        <SearchInput label={t('m.common.search')} placeholder={t('m.customers.searchHint')} value={search} onChange={setSearch} />
        <SelectFilter label={t('m.subs.plan')} value={planId} onChange={setPlanId} options={[{ value: '', label: t('m.common.all') }, ...(plans.data?.data ?? []).map((p) => ({ value: p.id, label: p.name }))]} />
      </FilterBar>
      <DataTable
        caption={t('m.subs.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(s) => s.id}
        href={(s) => `/m/subscriptions/${s.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Repeat} title={view === 'all' && !search && !planId ? t('m.subs.none') : t('m.payments.noMatch')} body={t('m.subs.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      {creating && <NewSubscription onClose={() => setCreating(false)} onCreated={(sid) => router.push(`/m/subscriptions/${sid}`)} />}
    </PortalPage>
  );
}

function NewSubscription({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const cadence = useCadence();
  const { id, mode } = useM();
  const plans = useMQ(['plans', 'active'], (m, md) => merchantApi.plans(m, md, { limit: 100, active: true }));
  const [planId, setPlanId] = useState('');
  const [customer, setCustomer] = useState<CustomerChoice>({ kind: 'email', email: '', name: '' });
  const [quantity, setQuantity] = useState('1');
  const [trial, setTrial] = useState('');
  const [mandateId, setMandateId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const existingId = customer.kind === 'existing' ? customer.id : '';
  const saved = useMQ(['customer', existingId], (m, md) => merchantApi.customer(m, md, existingId), { enabled: Boolean(existingId) });
  const mandates = (saved.data?.mandates ?? []).filter((x) => x.status === 'active');

  const plan = plans.data?.data.find((p) => p.id === planId) ?? null;
  const qtyBad = !/^[1-9]\d{0,3}$/.test(quantity) || Number(quantity) > 1000;
  const trialBad = trial !== '' && (!/^(0|[1-9]\d{0,2})$/.test(trial) || Number(trial) > 365);
  const invalid = !plan || !customerReady(customer) || qtyBad || trialBad;

  async function create() {
    if (invalid || !plan) return;
    setBusy(true);
    setError(null);
    try {
      const s = await merchantApi.createSubscription(id!, mode, {
        planId: plan.id,
        ...customerBody(customer),
        quantity: Number(quantity),
        trialDays: trial === '' ? undefined : Number(trial),
        mandateId: existingId && mandateId ? mandateId : undefined,
      });
      await client.invalidateQueries({ queryKey: ['m', id] });
      onCreated(s.id);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      wide
      title={t('m.subs.new')}
      description={t('m.subs.newBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button onClick={() => void create()} loading={busy} disabled={invalid}>
            {mandateId ? t('m.subs.startNow') : t('m.subs.createLink')}
          </Button>
        </>
      }
    >
      {plans.data && plans.data.data.length === 0 ? (
        <Notice tone="warning" action={<LinkButton href="/m/plans">{t('m.plans.new')}</LinkButton>}>
          {t('m.subs.needPlan')}
        </Notice>
      ) : (
        <SelectField
          label={t('m.subs.plan')}
          value={planId}
          onChange={(e) => setPlanId(e.target.value)}
          options={[{ value: '', label: t('m.subs.pickPlan') }, ...(plans.data?.data ?? []).map((p) => ({ value: p.id, label: `${p.name} — ${p.amount} ${p.asset} ${cadence(p.interval, p.intervalCount)}` }))]}
        />
      )}
      <CustomerPicker
        bare
        title={t('m.subs.who')}
        value={customer}
        onChange={(c) => {
          setCustomer(c);
          setMandateId('');
        }}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('m.subs.quantity')} inputMode="numeric" dir="ltr" value={quantity} onChange={(e) => setQuantity(e.target.value.trim())} error={qtyBad ? t('m.subs.quantityBad') : null} hint={t('m.subs.quantityHint')} />
        <Field
          label={t('m.plans.trialField')}
          inputMode="numeric"
          dir="ltr"
          value={trial}
          onChange={(e) => setTrial(e.target.value.trim())}
          placeholder={plan ? String(plan.trialDays) : ''}
          error={trialBad ? t('m.plans.trialBad') : null}
          hint={t('m.subs.trialHint')}
        />
      </div>
      {existingId && mandates.length > 0 && (
        <SelectField
          label={t('m.subs.savedMethod')}
          value={mandateId}
          onChange={(e) => setMandateId(e.target.value)}
          hint={t('m.subs.savedMethodHint')}
          options={[
            { value: '', label: t('m.subs.sendLinkInstead') },
            ...mandates.map((x) => ({ value: x.id, label: x.card ? `${t('m.method.card')} •••• ${x.card.last4 ?? ''}` : t('m.method.wallet') })),
          ]}
        />
      )}
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
