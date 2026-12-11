'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Network, Store } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { adminGrowthApi, type AgentStatus, type AgentView } from '@/lib/growth-api';
import {
  DataTable,
  DateText,
  GPage,
  GStatus,
  LoadMore,
  Money,
  Mono,
  Tabs,
  usePaged,
  type Column,
} from '@/components/growth/ui';

const TABS: AgentStatus[] = ['pending', 'approved', 'suspended', 'rejected', 'draft', 'invited'];

/**
 * Admin #50 — the agent network: the review queue (oldest first), and every
 * agent by status with its kind, its place in a super-agent's network, its
 * float and commission. Approving, suspending and the settlement view are on
 * the agent's own page.
 */
export default function AdminAgentsPage() {
  const t = useT();
  const [tab, setTab] = useState<AgentStatus>('pending');
  const list = usePaged<AgentView>(() => adminGrowthApi.agents(tab), [tab]);

  const columns: Array<Column<AgentView>> = [
    {
      key: 'name',
      header: t('g.onboard.businessName'),
      cell: (a) => (
        <Link
          href={`/admin/agents/${a.id}`}
          className="inline-flex items-center gap-2 font-medium text-primary hover:underline"
        >
          {a.kind === 'super_agent' ? (
            <Network className="h-4 w-4" aria-hidden />
          ) : (
            <Store className="h-4 w-4" aria-hidden />
          )}
          <bdi>{a.businessName ?? t('g.agent.untitled')}</bdi>
        </Link>
      ),
    },
    {
      key: 'code',
      header: t('g.net.code'),
      hideBelow: 'sm',
      cell: (a) => <Mono>{a.agentCode}</Mono>,
    },
    {
      key: 'kind',
      header: t('g.onboard.kind'),
      cell: (a) => t(`g.kind.${a.kind ?? a.requestedKind}` as MessageKey),
    },
    {
      key: 'parent',
      header: t('g.prof.network'),
      hideBelow: 'lg',
      cell: (a) =>
        a.parent ? (
          <bdi>{a.parent.businessName ?? a.parent.agentCode}</bdi>
        ) : a.kind === 'super_agent' ? (
          t('g.adm.subs', { count: a.subAgentCount })
        ) : (
          '—'
        ),
    },
    {
      key: 'city',
      header: t('g.onboard.city'),
      hideBelow: 'md',
      cell: (a) => (a.city ? <bdi>{a.city}</bdi> : '—'),
    },
    {
      key: 'float',
      header: t('g.float.card'),
      align: 'end',
      hideBelow: 'md',
      cell: (a) => (a.balances ? <Money value={a.balances.float} asset="PKR" /> : '—'),
    },
    {
      key: 'comm',
      header: t('g.agent.nav.commissions'),
      align: 'end',
      hideBelow: 'lg',
      cell: (a) => (a.balances ? <Money value={a.balances.commission} asset="PKR" /> : '—'),
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (a) => <GStatus status={a.status} /> },
    {
      key: 'when',
      header: t(tab === 'pending' ? 'g.adm.submitted' : 'g.adm.created'),
      hideBelow: 'sm',
      cell: (a) => <DateText iso={tab === 'pending' ? a.submittedAt : a.createdAt} relative />,
    },
  ];

  return (
    <GPage title={t('g.adm.agents')} description={t('g.adm.agentsIntro')}>
      <Tabs
        label={t('g.adm.agents')}
        tabs={TABS.map((s) => ({ id: s, label: t(`g.status.${s}` as MessageKey) }))}
        value={tab}
        onChange={setTab}
      />
      <DataTable
        caption={t('g.adm.agents')}
        columns={columns}
        rows={list.rows}
        rowKey={(a) => a.id}
        href={(a) => `/admin/agents/${a.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<p className="text-sm text-muted">{t('g.adm.noAgents')}</p>}
      />
      <LoadMore
        hasMore={list.hasMore}
        loading={list.loading}
        onMore={() => void list.more()}
        shown={list.rows?.length ?? 0}
      />
    </GPage>
  );
}
