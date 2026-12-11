'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, Scale } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { adminGrowthApi, saveDocument, type AgentKind, type AgentTx } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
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
  Notice,
  Panel,
  SelectField,
  Stat,
  Tabs,
  TextArea,
  useErrorText,
  type Column,
} from '@/components/growth/ui';
import { AgentTree } from '@/components/growth/agent-widgets';
import { RowSkeleton } from '@/components/pay/shared';

type Action = 'approve' | 'reject' | 'suspend' | 'reinstate';

/**
 * Admin #51 — one agent: the application and its papers, the decision
 * (approve as agent or super-agent, reject with a reason, suspend, reinstate —
 * a reviewer never decides their own), the float ledger and transactions, the
 * network, and the settlement with its reconciliation against the ledger.
 */
export default function AdminAgentPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const { id } = useParams<{ id: string }>();
  const q = useQuery({ queryKey: ['adm-agent', id], queryFn: () => adminGrowthApi.agent(id) });
  const tx = useQuery({
    queryKey: ['adm-agent-tx', id],
    queryFn: () => adminGrowthApi.agentTransactions(id),
  });
  const st = useQuery({
    queryKey: ['adm-agent-settle', id],
    queryFn: () => adminGrowthApi.agentSettlement(id),
    enabled: q.data?.agent.status === 'approved' || q.data?.agent.status === 'suspended',
  });
  const [tab, setTab] = useState<'overview' | 'transactions' | 'settlement' | 'network'>(
    'overview',
  );
  const [action, setAction] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [kind, setKind] = useState<AgentKind>('agent');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const a = q.data?.agent;

  const decide = async () => {
    if (!action) return;
    setBusy(true);
    setError(null);
    try {
      if (action === 'approve')
        await adminGrowthApi.decide(id, {
          decision: 'approve',
          kind,
          note: note.trim() || undefined,
        });
      else if (action === 'reject')
        await adminGrowthApi.decide(id, { decision: 'reject', note: note.trim() });
      else if (action === 'suspend') await adminGrowthApi.suspend(id, note.trim());
      else await adminGrowthApi.reinstate(id);
      setAction(null);
      setNote('');
      await qc.invalidateQueries({ queryKey: ['adm-agent', id] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const txColumns: Array<Column<AgentTx>> = [
    {
      key: 'kind',
      header: t('g.tx.col.kind'),
      cell: (r) => t(`g.tx.kind.${r.kind}` as MessageKey),
    },
    {
      key: 'customer',
      header: t('g.tx.col.customer'),
      hideBelow: 'md',
      cell: (r) => (r.customerLabel ? <bdi>{r.customerLabel}</bdi> : '—'),
    },
    {
      key: 'amount',
      header: t('g.tx.col.amount'),
      align: 'end',
      cell: (r) => <Money value={`${r.direction === 'in' ? '+' : '−'}${r.amount}`} asset="PKR" />,
    },
    {
      key: 'fee',
      header: t('g.cash.fee'),
      align: 'end',
      hideBelow: 'sm',
      cell: (r) => (Number(r.fee) > 0 ? <Money value={r.fee} asset="PKR" /> : '—'),
    },
    {
      key: 'comm',
      header: t('g.tx.col.commission'),
      align: 'end',
      hideBelow: 'sm',
      cell: (r) => (Number(r.commission) > 0 ? <Money value={r.commission} asset="PKR" /> : '—'),
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (r) => <GStatus status={r.status} /> },
    {
      key: 'entry',
      header: t('g.adm.entry'),
      hideBelow: 'lg',
      cell: (r) => (r.entryId ? <Mono>{r.entryId.slice(0, 8)}</Mono> : '—'),
    },
    {
      key: 'when',
      header: t('g.tx.col.when'),
      hideBelow: 'md',
      cell: (r) => <DateText iso={r.createdAt} time />,
    },
  ];

  if (q.error) return <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />;
  if (!a) return <RowSkeleton rows={5} />;
  const r = st.data;

  return (
    <GPage
      title={a.businessName ?? t('g.agent.untitled')}
      description={
        <span>
          <Mono>{a.agentCode}</Mono> · {t(`g.kind.${a.kind ?? a.requestedKind}` as MessageKey)}
        </span>
      }
      badge={<GStatus status={a.status} />}
      back={{ href: '/admin/agents', label: t('g.adm.agents') }}
      actions={
        <>
          {a.status === 'pending' && (
            <>
              <Button
                onClick={() => {
                  setKind(a.requestedKind);
                  setAction('approve');
                }}
              >
                {t('g.adm.approve')}
              </Button>
              <Button variant="outline" onClick={() => setAction('reject')}>
                {t('g.adm.reject')}
              </Button>
            </>
          )}
          {a.status === 'approved' && (
            <Button variant="destructive" onClick={() => setAction('suspend')}>
              {t('g.adm.suspend')}
            </Button>
          )}
          {a.status === 'suspended' && (
            <Button onClick={() => setAction('reinstate')}>{t('g.adm.reinstate')}</Button>
          )}
        </>
      }
    >
      <Tabs
        label={t('g.adm.agent')}
        tabs={[
          { id: 'overview', label: t('g.adm.tab.overview') },
          { id: 'transactions', label: t('g.adm.tab.transactions') },
          { id: 'settlement', label: t('g.adm.tab.settlement') },
          { id: 'network', label: t('g.adm.tab.network'), count: q.data?.subAgents.length },
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === 'overview' && (
        <>
          {a.balances && (
            <div className="grid gap-3 sm:grid-cols-3">
              <Stat
                label={t('g.float.card')}
                value={<Money value={a.balances.float} asset="PKR" />}
                tone={a.balances.lowFloat ? 'warn' : 'default'}
              />
              <Stat
                label={t('g.agent.nav.commissions')}
                value={<Money value={a.balances.commission} asset="PKR" />}
                tone="good"
              />
              <Stat label={t('g.prof.subAgents')} value={a.subAgentCount} />
            </div>
          )}
          <Panel title={t('g.adm.application')}>
            <DefinitionList
              items={[
                { label: t('g.onboard.businessName'), value: <bdi>{a.businessName ?? '—'}</bdi> },
                {
                  label: t('g.adm.requested'),
                  value: t(`g.kind.${a.requestedKind}` as MessageKey),
                },
                { label: t('g.onboard.address'), value: <bdi>{a.shopAddress ?? '—'}</bdi> },
                { label: t('g.onboard.city'), value: <bdi>{a.city ?? '—'}</bdi> },
                { label: t('g.onboard.phone'), value: <bdi dir="ltr">{a.phone ?? '—'}</bdi> },
                { label: t('g.adm.owner'), value: <Mono>{a.ownerUserId}</Mono> },
                {
                  label: t('g.prof.network'),
                  value: a.parent ? (
                    <Link className="text-primary" href={`/admin/agents/${a.parent.id}`}>
                      <bdi>{a.parent.businessName ?? a.parent.agentCode}</bdi>
                    </Link>
                  ) : (
                    t('g.prof.independent')
                  ),
                },
                {
                  label: t('g.adm.agreement'),
                  value: <DateText iso={a.agreementAcceptedAt} time />,
                },
                { label: t('g.adm.submitted'), value: <DateText iso={a.submittedAt} time /> },
                { label: t('g.adm.decided'), value: <DateText iso={a.decidedAt} time /> },
                {
                  label: t('g.adm.note'),
                  value: <bdi>{a.decisionNote ?? '—'}</bdi>,
                  hidden: !a.decisionNote,
                },
              ]}
            />
          </Panel>
          <Panel title={t('g.onboard.papers')}>
            {(a.documents ?? []).length === 0 ? (
              <p className="text-sm text-muted">{t('g.adm.noPapers')}</p>
            ) : (
              <ul className="space-y-2">
                {a.documents.map((d) => (
                  <li
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
                  >
                    <span className="flex items-center gap-2 text-sm">
                      <FileText className="h-4 w-4 text-muted" aria-hidden />{' '}
                      {t(`g.doc.${d.kind}` as MessageKey)} ·{' '}
                      <bdi className="text-muted">{d.fileName}</bdi>
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void adminGrowthApi
                          .agentDocument(a.id, d.id)
                          .then((res) => saveDocument(res, d.fileName))
                          .catch((e: unknown) => setError(errorText(e)))
                      }
                    >
                      {t('g.adm.open')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>
      )}

      {tab === 'transactions' && (
        <DataTable
          caption={t('g.adm.tab.transactions')}
          columns={txColumns}
          rows={tx.data?.data}
          rowKey={(x) => x.id}
          loading={tx.isLoading}
          error={tx.error}
          onRetry={() => void tx.refetch()}
          empty={<p className="text-sm text-muted">{t('g.tx.none')}</p>}
        />
      )}

      {tab === 'settlement' && (
        <>
          {!r && !st.error && <p className="text-sm text-muted">{t('g.adm.settleNone')}</p>}
          {st.error && <ApiErrorNotice error={st.error} onRetry={() => void st.refetch()} />}
          {r && (
            <>
              <Notice
                tone={r.reconciliation.matches ? 'success' : 'danger'}
                title={t(r.reconciliation.matches ? 'g.settle.matches' : 'g.settle.mismatch')}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Scale className="h-4 w-4" aria-hidden />
                  {t('g.adm.recon', {
                    floatLedger: r.reconciliation.float.ledger,
                    floatExpected: r.reconciliation.float.expected,
                    commLedger: r.reconciliation.commission.ledger,
                    commExpected: r.reconciliation.commission.expected,
                    inFlight: r.reconciliation.inFlight,
                  })}
                </span>
              </Notice>
              <div className="grid gap-3 sm:grid-cols-3">
                <Stat
                  label={t('g.settle.commissionDue')}
                  value={<Money value={r.settleable.commission} asset="PKR" />}
                  hint={t('g.settle.commissionDueHint', {
                    own: r.commission.own,
                    network: r.commission.network,
                  })}
                />
                <Stat
                  label={t('g.agent.nav.cashIn')}
                  value={<Money value={r.activity.cashIn.amount} asset="PKR" />}
                  hint={t('g.dash.ops', { count: r.activity.cashIn.count })}
                />
                <Stat
                  label={t('g.agent.nav.cashOut')}
                  value={<Money value={r.activity.cashOut.amount} asset="PKR" />}
                  hint={t('g.dash.ops', { count: r.activity.cashOut.count })}
                />
              </div>
              <Panel title={t('g.settle.history')}>
                <DataTable
                  caption={t('g.settle.history')}
                  columns={[
                    {
                      key: 'when',
                      header: t('g.tx.col.when'),
                      cell: (s) => <DateText iso={s.createdAt} time />,
                    },
                    {
                      key: 'c',
                      header: t('g.settle.commissionPart'),
                      align: 'end',
                      cell: (s) => <Money value={s.commissionPart} asset="PKR" />,
                    },
                    {
                      key: 'f',
                      header: t('g.settle.floatPart'),
                      align: 'end',
                      cell: (s) => <Money value={s.floatPart} asset="PKR" />,
                    },
                    {
                      key: 's',
                      header: t('g.tx.col.status'),
                      cell: (s) => <GStatus status={s.status} />,
                    },
                  ]}
                  rows={r.settlements}
                  rowKey={(s) => s.id}
                  empty={<p className="text-sm text-muted">{t('g.settle.none')}</p>}
                />
              </Panel>
            </>
          )}
        </>
      )}

      {tab === 'network' && (
        <Panel title={t('g.adm.tab.network')}>
          {q.data && (
            <AgentTree root={q.data.agent} subAgents={q.data.subAgents} hrefFor={(a) => `/admin/agents/${a.id}`} />
          )}
        </Panel>
      )}

      {error && !action && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      <Modal
        open={action !== null}
        title={action ? t(`g.adm.confirm.${action}` as MessageKey) : ''}
        description={action ? t(`g.adm.confirm.${action}.body` as MessageKey) : undefined}
        onClose={() => setAction(null)}
        busy={busy}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAction(null)} disabled={busy}>
              {t('g.cancel')}
            </Button>
            <Button
              variant={action === 'suspend' || action === 'reject' ? 'destructive' : 'primary'}
              loading={busy}
              disabled={(action === 'reject' || action === 'suspend') && note.trim().length < 3}
              onClick={() => void decide()}
            >
              {action ? t(`g.adm.${action}` as MessageKey) : ''}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {action === 'approve' && (
            <SelectField
              label={t('g.adm.approveAs')}
              value={kind}
              onChange={(e) => setKind(e.target.value as AgentKind)}
              options={[
                { value: 'agent', label: t('g.kind.agent') },
                { value: 'super_agent', label: t('g.kind.super_agent') },
              ]}
            />
          )}
          {action !== 'reinstate' && (
            <TextArea
              label={t(action === 'approve' ? 'g.adm.noteOptional' : 'g.adm.reason')}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              maxLength={500}
            />
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
        </div>
      </Modal>
    </GPage>
  );
}
