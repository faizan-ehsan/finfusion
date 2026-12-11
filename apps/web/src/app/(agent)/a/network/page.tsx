'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Send, UserPlus } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { agentsApi, type AgentView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  DataTable,
  GPage,
  GStatus,
  Money,
  Mono,
  Notice,
  Panel,
  useErrorText,
  type Column,
} from '@/components/growth/ui';
import { useAgent } from '@/components/growth/agent-shell';
import { AgentTree } from '@/components/growth/agent-widgets';

/**
 * Agent #10 — a super-agent's network: the sub-agents, their float and
 * status, and an invitation by @tag. The invitee fills in their own shop and
 * papers; operations approves them, as for any agent.
 */
export default function AgentNetworkPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const { agent } = useAgent();
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const q = useQuery({
    queryKey: ['agent-network'],
    queryFn: () => agentsApi.network(),
    enabled: agent?.kind === 'super_agent',
  });

  if (agent?.kind !== 'super_agent') {
    return (
      <GPage title={t('g.net.title')}>
        <Notice tone="info" title={t('g.net.superOnly')}>
          {t('g.net.superOnlyBody')}
        </Notice>
      </GPage>
    );
  }

  const columns: Array<Column<AgentView>> = [
    {
      key: 'name',
      header: t('g.onboard.businessName'),
      cell: (a) => (
        <span className="font-medium">
          <bdi>{a.businessName ?? t('g.agent.untitled')}</bdi>
        </span>
      ),
    },
    {
      key: 'code',
      header: t('g.net.code'),
      hideBelow: 'sm',
      cell: (a) => <Mono>{a.agentCode}</Mono>,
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
      cell: (a) =>
        a.balances ? (
          <Money
            value={a.balances.float}
            asset="PKR"
            className={a.balances.lowFloat ? 'text-warning' : ''}
          />
        ) : (
          '—'
        ),
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (a) => <GStatus status={a.status} /> },
    {
      key: 'act',
      header: t('g.actions'),
      cell: (a) =>
        a.status === 'approved' ? (
          <Link
            href={`/a/network/float?sub=${a.id}`}
            className="inline-flex items-center gap-1 text-sm font-semibold text-primary"
          >
            <Send className="h-3.5 w-3.5" aria-hidden /> {t('g.net.moveFloat')}
          </Link>
        ) : null,
    },
  ];

  return (
    <GPage title={t('g.net.title')} description={t('g.net.intro')}>
      <Panel title={t('g.net.invite')} description={t('g.net.inviteHint')}>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setMsg(null);
            agentsApi
              .invite(handle.trim())
              .then(async () => {
                setMsg({ ok: true, text: t('g.net.invited', { handle: handle.trim() }) });
                setHandle('');
                await qc.invalidateQueries({ queryKey: ['agent-network'] });
              })
              .catch((err: unknown) => setMsg({ ok: false, text: errorText(err) }))
              .finally(() => setBusy(false));
          }}
        >
          <div className="min-w-[14rem] flex-1">
            <Field
              label={t('g.net.handle')}
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              dir="ltr"
              placeholder="@tag"
              required
            />
          </div>
          <Button type="submit" loading={busy} disabled={handle.trim().length < 2}>
            <UserPlus className="h-4 w-4" aria-hidden /> {t('g.net.inviteAction')}
          </Button>
        </form>
        {msg && (
          <p
            role={msg.ok ? 'status' : 'alert'}
            className={msg.ok ? 'mt-3 text-sm text-success' : 'mt-3 text-sm text-danger'}
          >
            {msg.text}
          </p>
        )}
      </Panel>
      {agent && q.data && (
        <Panel title={t('g.net.tree')}>
          <AgentTree root={agent} subAgents={q.data.data} />
        </Panel>
      )}
      <Panel title={t('g.net.subAgents', { count: q.data?.data.length ?? 0 })}>
        <DataTable
          caption={t('g.net.title')}
          columns={columns}
          rows={q.data?.data}
          rowKey={(a) => a.id}
          loading={q.isLoading}
          error={q.error}
          onRetry={() => void q.refetch()}
          empty={<p className="text-sm text-muted">{t('g.net.none')}</p>}
        />
      </Panel>
    </GPage>
  );
}
