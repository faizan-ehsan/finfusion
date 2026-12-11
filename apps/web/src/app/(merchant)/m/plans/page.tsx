'use client';

import { useState } from 'react';
import { Plus, Repeat } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM } from '@/lib/use-merchant';
import { FIAT_CURRENCIES, amountMinor, assetScale } from '@/lib/invoice-math';
import { merchantApi, type Plan, type PlanInterval } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState } from '@/components/pay/shared';
import { DataTable, LoadMore, Modal, Notice, PortalPage, SelectField, StatusBadge, Switch, Tabs, TextArea, usePaged, useErrorText, type Column } from '@/components/merchant/ui';
import { PlanPrice, useCadence } from '@/components/merchant/subscriptions';

/**
 * Screen #19 — plans: what a subscription costs and how often, with a free
 * trial and the rule for switching into it mid-period (prorate or not).
 *
 * A plan nobody has subscribed to can be changed freely. Once someone has, its
 * price and period are fixed — they agreed to them — so the builder says so and
 * offers the way forward: a new plan, and moving subscribers to it (#21).
 * Archiving stops new subscriptions without touching existing ones.
 */

const INTERVALS: PlanInterval[] = ['day', 'week', 'month', 'year'];
const COUNT_MAX: Record<PlanInterval, number> = { day: 365, week: 52, month: 12, year: 1 };

export default function PlansPage() {
  const t = useT();
  const { id, mode, can } = useM();
  const [view, setView] = useState<'active' | 'all'>('active');
  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const list = usePaged<Plan>((cursor) => merchantApi.plans(id!, mode, { limit: 50, cursor, active: view === 'active' ? true : undefined }), [id, mode, view]);
  const write = can('subscriptions:write');

  const columns: Array<Column<Plan>> = [
    {
      key: 'name',
      header: t('m.common.name'),
      cell: (p) => (
        <span>
          <bdi className="font-medium">{p.name}</bdi>
          {p.description && (
            <span className="block text-xs text-muted line-clamp-1">
              <bdi>{p.description}</bdi>
            </span>
          )}
        </span>
      ),
    },
    { key: 'price', header: t('m.plans.price'), cell: (p) => <PlanPrice amount={p.amount} asset={p.asset} interval={p.interval} count={p.intervalCount} /> },
    { key: 'trial', header: t('m.plans.trial'), cell: (p) => (p.trialDays > 0 ? t('m.plans.trialDays', { count: p.trialDays }) : t('m.plans.noTrial')), hideBelow: 'md' },
    { key: 'subs', header: t('m.plans.subscribers'), cell: (p) => <span className="tabular-nums">{p.subscribers}</span>, hideBelow: 'sm' },
    { key: 'status', header: t('m.common.status'), cell: (p) => <StatusBadge status={p.active ? 'active' : 'archived'} /> },
    {
      key: 'edit',
      header: '',
      align: 'end',
      cell: (p) =>
        write ? (
          <Button size="sm" variant="ghost" onClick={() => setEditing(p)} aria-label={t('m.plans.editAria', { name: p.name })}>
            {t('m.common.edit')}
          </Button>
        ) : null,
    },
  ];

  return (
    <PortalPage
      title={t('m.plans.title')}
      description={t('m.plans.subtitle')}
      perm="subscriptions:read"
      actions={
        write && (
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.plans.new')}
          </Button>
        )
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      <Tabs
        label={t('m.plans.title')}
        value={view}
        onChange={setView}
        tabs={[
          { id: 'active', label: t('m.plans.view.active') },
          { id: 'all', label: t('m.plans.view.all') },
        ]}
      />
      <DataTable
        caption={t('m.plans.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(p) => p.id}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Repeat} title={t('m.plans.none')} body={t('m.plans.noneBody')} action={write ? <Button onClick={() => setEditing('new')}>{t('m.plans.new')}</Button> : undefined} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      {editing && (
        <PlanBuilder
          key={editing === 'new' ? 'new' : editing.id}
          plan={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(p, created) => {
            setEditing(null);
            setNotice(created ? t('m.plans.created', { name: p.name }) : t('m.plans.saved', { name: p.name }));
            void list.reload();
          }}
        />
      )}
    </PortalPage>
  );
}

function PlanBuilder({ plan, onClose, onSaved }: { plan: Plan | null; onClose: () => void; onSaved: (p: Plan, created: boolean) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const cadence = useCadence();
  const { id, mode, merchant } = useM();
  const [name, setName] = useState(plan?.name ?? '');
  const [description, setDescription] = useState(plan?.description ?? '');
  const [asset, setAsset] = useState(plan?.asset ?? merchant?.defaultAsset ?? 'PKR');
  const [amount, setAmount] = useState(plan?.amount ?? '');
  const [unit, setUnit] = useState<PlanInterval>(plan?.interval ?? 'month');
  const [count, setCount] = useState(String(plan?.intervalCount ?? 1));
  const [trial, setTrial] = useState(String(plan?.trialDays ?? 0));
  const [proration, setProration] = useState<'prorate' | 'none'>(plan?.proration ?? 'prorate');
  const [active, setActive] = useState(plan?.active ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = plan !== null && plan.subscribers > 0;

  const scale = assetScale(asset);
  const amountBad = amount !== '' && amountMinor(amount, scale) === null;
  const countN = Number(count);
  const countBad = !/^[1-9]\d{0,2}$/.test(count) || countN > COUNT_MAX[unit];
  const trialBad = !/^(0|[1-9]\d{0,2})$/.test(trial) || Number(trial) > 365;
  const invalid = name.trim() === '' || amount === '' || amountBad || countBad || trialBad;

  async function save() {
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      const priceFields = locked ? {} : { amount, interval: unit, intervalCount: countN };
      const p = plan
        ? await merchantApi.updatePlan(id!, mode, plan.id, { name: name.trim(), description: description.trim() || null, ...priceFields, trialDays: Number(trial), proration, active })
        : await merchantApi.createPlan(id!, mode, { name: name.trim(), description: description.trim() || null, asset, amount, interval: unit, intervalCount: countN, trialDays: Number(trial), proration });
      await client.invalidateQueries({ queryKey: ['m', id] });
      onSaved(p, plan === null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      wide
      title={plan ? t('m.plans.edit', { name: plan.name }) : t('m.plans.new')}
      description={t('m.plans.builderBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button onClick={() => void save()} loading={busy} disabled={invalid}>
            {plan ? t('m.common.save') : t('m.plans.create')}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('m.common.name')} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required hint={t('m.plans.nameHint')} />
        <SelectField label={t('m.common.currency')} value={asset} onChange={(e) => setAsset(e.target.value)} disabled={plan !== null} options={FIAT_CURRENCIES.map((c) => ({ value: c, label: c }))} hint={plan ? t('m.plans.currencyFixed') : undefined} />
      </div>
      <TextArea label={t('m.common.description')} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} rows={2} hint={t('m.plans.descriptionHint')} />
      {locked && <Notice tone="info">{t('m.plans.locked', { count: plan?.subscribers ?? 0 })}</Notice>}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          label={t('m.plans.amount', { asset })}
          inputMode="decimal"
          dir="ltr"
          value={amount}
          onChange={(e) => setAmount(e.target.value.trim())}
          disabled={locked}
          error={amountBad ? t('m.inv.lineProblem.unitAmount', { places: scale }) : null}
        />
        <Field label={t('m.plans.every')} inputMode="numeric" dir="ltr" value={count} onChange={(e) => setCount(e.target.value.trim())} disabled={locked || unit === 'year'} error={countBad ? t('m.plans.countBad', { max: COUNT_MAX[unit] }) : null} />
        <SelectField
          label={t('m.plans.interval')}
          value={unit}
          onChange={(e) => {
            const next = e.target.value as PlanInterval;
            setUnit(next);
            if (next === 'year') setCount('1');
          }}
          disabled={locked}
          options={INTERVALS.map((i) => ({ value: i, label: t(`m.plans.unit.${i}` as MessageKey) }))}
        />
      </div>
      {!countBad && amount && !amountBad && (
        <p className="text-sm text-muted">
          {t('m.plans.preview', { amount, asset, cadence: cadence(unit, countN) })}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('m.plans.trialField')} inputMode="numeric" dir="ltr" value={trial} onChange={(e) => setTrial(e.target.value.trim())} error={trialBad ? t('m.plans.trialBad') : null} hint={t('m.plans.trialHint')} />
      </div>
      <fieldset>
        <legend className="mb-2 text-sm font-medium">{t('m.plans.proration')}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {(['prorate', 'none'] as const).map((p) => (
            <label key={p} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm', proration === p ? 'border-primary bg-primary/5' : 'border-border hover:bg-surface-2')}>
              <input type="radio" name="proration" className="mt-0.5 accent-[var(--color-primary)]" checked={proration === p} onChange={() => setProration(p)} />
              <span>
                <span className="block font-medium">{t(`m.plans.proration.${p}` as MessageKey)}</span>
                <span className="block text-xs text-muted">{t(`m.plans.prorationHint.${p}` as MessageKey)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {plan && <Switch checked={active} onChange={setActive} label={t('m.plans.activeLabel')} description={t('m.plans.activeHint')} />}
      {mode === 'test' && <p className="text-xs text-muted">{t('m.plans.testHint')}</p>}
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
