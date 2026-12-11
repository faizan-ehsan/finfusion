'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Megaphone, Plus } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { adminGrowthApi, type CampaignView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DataTable,
  DateText,
  DefinitionList,
  GPage,
  GStatus,
  Modal,
  Money,
  Mono,
  Progress,
  SelectField,
  TextArea,
  useErrorText,
  type Column,
} from '@/components/growth/ui';

const CATEGORIES = [
  '',
  'electricity',
  'gas',
  'water',
  'telecom',
  'internet',
  'tv',
  'education',
  'government',
  'insurance',
] as const;
type CampaignAction = 'submit' | 'approve' | 'reject' | 'pause' | 'resume' | 'end';
const NEXT: Record<CampaignView['status'], CampaignAction[]> = {
  draft: ['submit'],
  pending_approval: ['approve', 'reject'],
  active: ['pause', 'end'],
  paused: ['resume', 'end'],
  ended: [],
};

const EMPTY = {
  kind: 'cashback' as 'cashback' | 'promo',
  code: '',
  name: '',
  description: '',
  trigger: 'bill_paid',
  category: '',
  percent: '10',
  maxPerGrant: '200',
  perUserLimit: '',
  budget: '100000',
  startsAt: '',
  endsAt: '',
};

/**
 * Admin #52 — the campaign manager: every cashback and promo campaign with its
 * budget and what it has spent; a builder for a new one (the rules, the
 * budget, the dates); and the approval flow — drafted, sent for approval,
 * approved by someone else (four eyes), paused, resumed, ended.
 */
export default function AdminCampaignsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['adm-campaigns'], queryFn: () => adminGrowthApi.campaigns() });
  const [building, setBuilding] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ['adm-campaign', open],
    queryFn: () => adminGrowthApi.campaign(open ?? ''),
    enabled: Boolean(open),
  });

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['adm-campaigns'] });
    if (open) await qc.invalidateQueries({ queryKey: ['adm-campaign', open] });
  };

  const act = async (c: CampaignView, a: CampaignAction) => {
    setBusy(`${c.id}:${a}`);
    setError(null);
    try {
      await adminGrowthApi.campaignAction(c.id, a);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    setBusy('create');
    setError(null);
    try {
      const body: Record<string, unknown> = {
        kind: form.kind,
        code: form.code.trim().toUpperCase(),
        name: form.name.trim(),
        budget: form.budget.trim(),
      };
      if (form.description.trim()) body.description = form.description.trim();
      if (form.startsAt) body.startsAt = new Date(form.startsAt).toISOString();
      if (form.endsAt) body.endsAt = new Date(form.endsAt).toISOString();
      if (form.kind === 'cashback') {
        Object.assign(body, {
          trigger: form.trigger,
          percent: Number(form.percent),
          maxPerGrant: form.maxPerGrant.trim(),
        });
        if (form.category) body.category = form.category;
        if (form.perUserLimit) body.perUserLimit = Number(form.perUserLimit);
      }
      await adminGrowthApi.createCampaign(body);
      setBuilding(false);
      setForm(EMPTY);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const columns: Array<Column<CampaignView>> = [
    {
      key: 'name',
      header: t('g.cmp.name'),
      cell: (c) => (
        <button
          type="button"
          className="text-start font-medium text-primary hover:underline"
          onClick={() => setOpen(c.id)}
        >
          <bdi>{c.name}</bdi>
          <span className="block text-xs text-muted">
            <Mono>{c.code}</Mono>
          </span>
        </button>
      ),
    },
    { key: 'kind', header: t('g.cmp.kind'), cell: (c) => t(`g.cmp.kind.${c.kind}` as MessageKey) },
    {
      key: 'rule',
      header: t('g.cmp.rule'),
      hideBelow: 'md',
      cell: (c) =>
        c.kind === 'cashback'
          ? t('g.cmp.ruleText', {
              percent: c.percent ?? 0,
              max: c.maxPerGrant ?? '—',
              trigger: t(`g.cmp.trigger.${c.trigger ?? 'bill_paid'}` as MessageKey),
            })
          : '—',
    },
    {
      key: 'budget',
      header: t('g.cmp.budget'),
      cell: (c) => (
        <div className="min-w-[8rem]">
          <Progress
            value={Number(c.spent)}
            max={Number(c.budget)}
            label={t('g.cmp.spentOf', { spent: c.spent, budget: c.budget })}
          />
          <p className="mt-1 text-xs text-muted">
            {t('g.cmp.spentOf', { spent: c.spent, budget: c.budget })}
          </p>
        </div>
      ),
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (c) => <GStatus status={c.status} /> },
    {
      key: 'act',
      header: t('g.actions'),
      cell: (c) => (
        <div className="flex flex-wrap gap-1">
          {NEXT[c.status].map((a) => (
            <Button
              key={a}
              size="sm"
              variant={a === 'approve' || a === 'submit' || a === 'resume' ? 'primary' : 'outline'}
              loading={busy === `${c.id}:${a}`}
              onClick={() => void act(c, a)}
            >
              {t(`g.cmp.act.${a}` as MessageKey)}
            </Button>
          ))}
        </div>
      ),
    },
  ];

  const d = detail.data;
  return (
    <GPage
      title={t('g.cmp.title')}
      description={t('g.cmp.intro')}
      actions={
        <Button onClick={() => setBuilding(true)}>
          <Plus className="h-4 w-4" aria-hidden /> {t('g.cmp.new')}
        </Button>
      }
    >
      {error && !building && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <DataTable
        caption={t('g.cmp.title')}
        columns={columns}
        rows={q.data?.data}
        rowKey={(c) => c.id}
        loading={q.isLoading}
        error={q.error}
        onRetry={() => void q.refetch()}
        empty={<p className="text-sm text-muted">{t('g.cmp.none')}</p>}
      />

      <Modal
        open={building}
        title={t('g.cmp.new')}
        description={t('g.cmp.newHint')}
        onClose={() => setBuilding(false)}
        busy={busy === 'create'}
        wide
        footer={
          <>
            <Button variant="ghost" onClick={() => setBuilding(false)}>
              {t('g.cancel')}
            </Button>
            <Button loading={busy === 'create'} onClick={() => void create()}>
              {t('g.cmp.saveDraft')}
            </Button>
          </>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            label={t('g.cmp.kind')}
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value as 'cashback' | 'promo' })}
            options={[
              { value: 'cashback', label: t('g.cmp.kind.cashback') },
              { value: 'promo', label: t('g.cmp.kind.promo') },
            ]}
          />
          <Field
            label={t('g.cmp.code')}
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
            dir="ltr"
            hint={t('g.cmp.codeHint')}
          />
          <div className="sm:col-span-2">
            <Field
              label={t('g.cmp.name')}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              maxLength={80}
            />
          </div>
          <div className="sm:col-span-2">
            <TextArea
              label={t('g.cmp.description')}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              rows={2}
              maxLength={300}
            />
          </div>
          {form.kind === 'cashback' && (
            <>
              <SelectField
                label={t('g.cmp.trigger')}
                value={form.trigger}
                onChange={(e) =>
                  setForm({
                    ...form,
                    trigger: e.target.value,
                    category: e.target.value === 'bill_paid' ? form.category : '',
                  })
                }
                options={['bill_paid', 'topup', 'merchant_payment'].map((v) => ({
                  value: v,
                  label: t(`g.cmp.trigger.${v}` as MessageKey),
                }))}
              />
              <SelectField
                label={t('g.cmp.category')}
                value={form.category}
                disabled={form.trigger !== 'bill_paid'}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                options={CATEGORIES.map((c) => ({
                  value: c,
                  label: c ? t(`g.cat.${c}` as MessageKey) : t('g.all'),
                }))}
              />
              <Field
                label={t('g.cmp.percent')}
                value={form.percent}
                onChange={(e) => setForm({ ...form, percent: e.target.value })}
                inputMode="decimal"
                dir="ltr"
              />
              <Field
                label={t('g.cmp.maxPerGrant')}
                value={form.maxPerGrant}
                onChange={(e) => setForm({ ...form, maxPerGrant: e.target.value })}
                inputMode="decimal"
                dir="ltr"
              />
              <Field
                label={t('g.cmp.perUser')}
                value={form.perUserLimit}
                onChange={(e) =>
                  setForm({ ...form, perUserLimit: e.target.value.replace(/\D/g, '') })
                }
                inputMode="numeric"
                dir="ltr"
                hint={t('g.cmp.perUserHint')}
              />
            </>
          )}
          <Field
            label={t('g.cmp.budget')}
            value={form.budget}
            onChange={(e) => setForm({ ...form, budget: e.target.value })}
            inputMode="decimal"
            dir="ltr"
            hint={t('g.cmp.budgetHint')}
          />
          <Field
            label={t('g.cmp.starts')}
            type="datetime-local"
            value={form.startsAt}
            onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
          />
          <Field
            label={t('g.cmp.ends')}
            type="datetime-local"
            value={form.endsAt}
            onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
          />
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
      </Modal>

      <Modal
        open={Boolean(open)}
        title={d?.campaign.name ?? t('g.cmp.title')}
        onClose={() => setOpen(null)}
        wide
      >
        {detail.error && <ApiErrorNotice error={detail.error} />}
        {!d && !detail.error && (
          <Megaphone className="mx-auto h-8 w-8 animate-pulse text-muted" aria-hidden />
        )}
        {d && (
          <div className="space-y-4">
            <DefinitionList
              items={[
                { label: t('g.cmp.code'), value: <Mono>{d.campaign.code}</Mono> },
                { label: t('g.tx.col.status'), value: <GStatus status={d.campaign.status} /> },
                {
                  label: t('g.cmp.budget'),
                  value: <Money value={d.campaign.budget} asset="PKR" />,
                },
                {
                  label: t('g.cmp.remaining'),
                  value: <Money value={d.campaign.remaining} asset="PKR" />,
                },
                {
                  label: t('g.cmp.ledgerSpent'),
                  value: d.stats.ledgerSpent ? (
                    <Money value={d.stats.ledgerSpent} asset="PKR" />
                  ) : (
                    '—'
                  ),
                },
                {
                  label: t('g.cmp.paidOut'),
                  value: t('g.cmp.paidCount', {
                    paid: d.stats.paid,
                    people: d.stats.people,
                    pending: d.stats.pending,
                  }),
                },
                { label: t('g.cmp.starts'), value: <DateText iso={d.campaign.startsAt} time /> },
                { label: t('g.cmp.ends'), value: <DateText iso={d.campaign.endsAt} time /> },
                {
                  label: t('g.cmp.approvedBy'),
                  value: d.campaign.approvedBy ? <Mono>{d.campaign.approvedBy}</Mono> : '—',
                },
              ]}
            />
            <div>
              <p className="mb-2 text-sm font-semibold">{t('g.cmp.recent')}</p>
              {d.recent.length === 0 ? (
                <p className="text-sm text-muted">{t('g.rw.noGrants')}</p>
              ) : (
                <ul className="divide-y divide-border text-sm">
                  {d.recent.map((g) => (
                    <li key={g.id} className="flex justify-between gap-2 py-2">
                      <span className="truncate">
                        <bdi>{g.description}</bdi>
                      </span>
                      <span className="flex items-center gap-2">
                        <Money value={g.amount} asset="PKR" />
                        <GStatus status={g.status} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Modal>
    </GPage>
  );
}
