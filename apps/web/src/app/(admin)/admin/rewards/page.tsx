'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Scale, Sparkles } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { adminGrowthApi, type PromoCodeView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DataTable,
  DateText,
  GPage,
  GStatus,
  Kpi,
  KpiGrid,
  Modal,
  Money,
  Mono,
  Notice,
  Panel,
  SelectField,
  useErrorText,
  type Column,
} from '@/components/growth/ui';

type Overview = Awaited<ReturnType<typeof adminGrowthApi.rewardsOverview>>;
type Mission = Overview['missions'][number];

/**
 * Admin #54 — rewards and points ops: the points liability (what every
 * outstanding point is worth) reconciled with the ledger, the missions and
 * how often each was claimed, and the promo codes — made, used, switched off.
 */
export default function AdminRewardsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['adm-rewards'],
    queryFn: () => adminGrowthApi.rewardsOverview(),
  });
  const [making, setMaking] = useState(false);
  const [form, setForm] = useState({
    campaignId: '',
    code: '',
    reward: '100',
    maxRedemptions: '100',
    expiresAt: '',
    description: '',
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const o = q.data;
  const promoCampaigns = (o?.campaigns ?? []).filter(
    (c) => c.kind === 'promo' && c.status !== 'ended',
  );

  const create = async () => {
    setBusy('create');
    setError(null);
    try {
      await adminGrowthApi.createPromo({
        campaignId: form.campaignId || promoCampaigns[0]?.id || '',
        code: form.code.trim().toUpperCase(),
        reward: form.reward.trim(),
        maxRedemptions: Number(form.maxRedemptions),
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : '',
        description: form.description.trim() || undefined,
      });
      setMaking(false);
      await qc.invalidateQueries({ queryKey: ['adm-rewards'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (p: PromoCodeView) => {
    setBusy(p.id);
    setError(null);
    try {
      await adminGrowthApi.promoStatus(p.id, p.status !== 'active');
      await qc.invalidateQueries({ queryKey: ['adm-rewards'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const promoColumns: Array<Column<PromoCodeView>> = [
    { key: 'code', header: t('g.promo.code'), cell: (p) => <Mono>{p.code}</Mono> },
    {
      key: 'reward',
      header: t('g.adm.reward'),
      align: 'end',
      cell: (p) => <Money value={p.reward} asset="PKR" />,
    },
    {
      key: 'used',
      header: t('g.adm.used'),
      align: 'end',
      cell: (p) => `${p.redeemed} / ${p.maxRedemptions}`,
    },
    {
      key: 'expires',
      header: t('g.adm.expires'),
      hideBelow: 'sm',
      cell: (p) => <DateText iso={p.expiresAt} />,
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (p) => <GStatus status={p.status} /> },
    {
      key: 'act',
      header: t('g.actions'),
      cell: (p) => (
        <Button size="sm" variant="outline" loading={busy === p.id} onClick={() => void toggle(p)}>
          {t(p.status === 'active' ? 'g.adm.disable' : 'g.adm.enable')}
        </Button>
      ),
    },
  ];
  const missionColumns: Array<Column<Mission>> = [
    {
      key: 'title',
      header: t('g.adm.mission'),
      cell: (m) => (
        <span className="font-medium">
          <bdi>{m.title}</bdi>
        </span>
      ),
    },
    {
      key: 'goal',
      header: t('g.adm.goal'),
      hideBelow: 'sm',
      cell: (m) => <bdi dir="ltr">{`${m.target} × ${m.metric} · ${m.period}`}</bdi>,
    },
    { key: 'reward', header: t('g.adm.reward'), cell: (m) => <bdi>{m.reward}</bdi> },
    { key: 'claims', header: t('g.adm.claims'), align: 'end', cell: (m) => m.claims },
    {
      key: 'active',
      header: t('g.tx.col.status'),
      cell: (m) => <GStatus status={m.active ? 'active' : 'disabled'} />,
    },
  ];

  return (
    <GPage
      title={t('g.adm.rewards')}
      description={t('g.adm.rewardsIntro')}
      actions={
        <Button onClick={() => setMaking(true)} disabled={promoCampaigns.length === 0}>
          <Plus className="h-4 w-4" aria-hidden /> {t('g.adm.newPromo')}
        </Button>
      }
    >
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {error && !making && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {o && (
        <>
          <KpiGrid>
            <Kpi
              label={t('g.adm.liability')}
              value={<Money value={o.points.liability} asset="PKR" />}
              icon={Sparkles}
              hint={t('g.adm.outstandingPoints', {
                points: o.points.outstandingPoints.toLocaleString('en-PK'),
              })}
            />
            <Kpi
              label={t('g.adm.pointsEarned')}
              value={o.points.pointsEarned.toLocaleString('en-PK')}
            />
            <Kpi
              label={t('g.adm.pointsRedeemed')}
              value={o.points.pointsRedeemed.toLocaleString('en-PK')}
            />
            <Kpi label={t('g.adm.holders')} value={o.points.holders} />
          </KpiGrid>
          <Notice
            tone={o.points.matches === false ? 'danger' : o.points.matches ? 'success' : 'info'}
            title={t(o.points.matches === false ? 'g.settle.mismatch' : 'g.settle.matches')}
          >
            <span className="inline-flex items-center gap-1.5">
              <Scale className="h-4 w-4" aria-hidden />{' '}
              {t('g.adm.liabilityRecon', {
                expected: o.points.liability,
                ledger: o.points.ledger ?? '—',
              })}
            </span>
          </Notice>
          <Panel title={t('g.adm.promoCodes')}>
            <DataTable
              caption={t('g.adm.promoCodes')}
              columns={promoColumns}
              rows={o.promoCodes}
              rowKey={(p) => p.id}
              empty={<p className="text-sm text-muted">{t('g.adm.noPromos')}</p>}
            />
            {promoCampaigns.length === 0 && (
              <p className="mt-2 text-xs text-muted">{t('g.adm.needPromoCampaign')}</p>
            )}
          </Panel>
          <Panel title={t('g.adm.missions')}>
            <DataTable
              caption={t('g.adm.missions')}
              columns={missionColumns}
              rows={o.missions}
              rowKey={(m) => m.code}
              empty={<p className="text-sm text-muted">{t('g.ms.none')}</p>}
            />
          </Panel>
        </>
      )}

      <Modal
        open={making}
        title={t('g.adm.newPromo')}
        onClose={() => setMaking(false)}
        busy={busy === 'create'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setMaking(false)}>
              {t('g.cancel')}
            </Button>
            <Button loading={busy === 'create'} onClick={() => void create()}>
              {t('g.adm.createPromo')}
            </Button>
          </>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <SelectField
              label={t('g.adm.campaign')}
              value={form.campaignId || promoCampaigns[0]?.id || ''}
              onChange={(e) => setForm({ ...form, campaignId: e.target.value })}
              options={promoCampaigns.map((c) => ({ value: c.id, label: `${c.name} · ${c.code}` }))}
            />
          </div>
          <Field
            label={t('g.promo.code')}
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
            dir="ltr"
            hint={t('g.adm.promoCodeHint')}
          />
          <Field
            label={t('g.adm.reward')}
            value={form.reward}
            onChange={(e) => setForm({ ...form, reward: e.target.value })}
            inputMode="decimal"
            dir="ltr"
          />
          <Field
            label={t('g.adm.maxRedemptions')}
            value={form.maxRedemptions}
            onChange={(e) =>
              setForm({ ...form, maxRedemptions: e.target.value.replace(/\D/g, '') })
            }
            inputMode="numeric"
            dir="ltr"
          />
          <Field
            label={t('g.adm.expires')}
            type="datetime-local"
            value={form.expiresAt}
            onChange={(e) => setForm({ ...form, expiresAt: e.target.value })}
          />
          <div className="sm:col-span-2">
            <Field
              label={t('g.cmp.description')}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              maxLength={200}
            />
          </div>
        </div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
      </Modal>
    </GPage>
  );
}
