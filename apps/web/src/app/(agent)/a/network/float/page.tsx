'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { agentsApi, type AgentTx } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  DataTable,
  DateText,
  GPage,
  GStatus,
  Money,
  Notice,
  Panel,
  SelectField,
  isAmount,
  useErrorText,
  useGuardedAction,
  type Column,
} from '@/components/growth/ui';
import { useAgent } from '@/components/growth/agent-shell';

/** Agent #11 — a super-agent moves float to a sub-agent (S32) or calls it back (S33), behind a step-up. */
function DistributeFloat() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const params = useSearchParams();
  const { agent, refresh } = useAgent();
  const net = useQuery({
    queryKey: ['agent-network'],
    queryFn: () => agentsApi.network(),
    enabled: agent?.kind === 'super_agent',
  });
  const approved = (net.data?.data ?? []).filter((a) => a.status === 'approved');
  const [sub, setSub] = useState(params.get('sub') ?? '');
  const [direction, setDirection] = useState<'distribute' | 'recall'>('distribute');
  const [amount, setAmount] = useState('');
  const [done, setDone] = useState<AgentTx | null>(null);
  const guard = useGuardedAction(t('g.netf.stepUpReason'));
  useEffect(() => {
    if (!sub && approved[0]) setSub(approved[0].id);
  }, [sub, approved]);
  const subTx = useQuery({
    queryKey: ['agent-sub-tx', sub],
    queryFn: () => agentsApi.subTransactions(sub),
    enabled: Boolean(sub),
  });
  const chosen = approved.find((a) => a.id === sub);

  if (agent?.kind !== 'super_agent') {
    return (
      <Notice tone="info" title={t('g.net.superOnly')}>
        {t('g.net.superOnlyBody')}
      </Notice>
    );
  }

  const columns: Array<Column<AgentTx>> = [
    {
      key: 'kind',
      header: t('g.tx.col.kind'),
      cell: (r) => t(`g.tx.kind.${r.kind}` as MessageKey),
    },
    {
      key: 'amount',
      header: t('g.tx.col.amount'),
      align: 'end',
      cell: (r) => <Money value={r.amount} asset="PKR" />,
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (r) => <GStatus status={r.status} /> },
    {
      key: 'when',
      header: t('g.tx.col.when'),
      hideBelow: 'sm',
      cell: (r) => <DateText iso={r.createdAt} time />,
    },
  ];

  return (
    <>
      {approved.length === 0 && net.data && (
        <Notice tone="info" title={t('g.netf.noneTitle')}>
          {t('g.netf.noneBody')}
        </Notice>
      )}
      {approved.length > 0 && (
        <Panel
          title={t('g.netf.form')}
          description={t('g.netf.formHint', { float: agent.balances?.float ?? '0.00' })}
        >
          <form
            className="grid gap-4 sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              void guard.run(async () => {
                const tx = await agentsApi.transferFloat(
                  sub,
                  { amount: amount.trim(), direction },
                  {},
                );
                setDone(tx);
                setAmount('');
                refresh();
                await qc.invalidateQueries({ queryKey: ['agent-network'] });
                await qc.invalidateQueries({ queryKey: ['agent-sub-tx', sub] });
                await qc.invalidateQueries({ queryKey: ['agent-dashboard'] });
              });
            }}
          >
            <SelectField
              label={t('g.netf.subAgent')}
              value={sub}
              onChange={(e) => setSub(e.target.value)}
              options={approved.map((a) => ({
                value: a.id,
                label: `${a.businessName ?? a.agentCode} · ${a.agentCode}`,
              }))}
            />
            <fieldset className="space-y-1.5">
              <legend className="text-sm font-medium">{t('g.netf.direction')}</legend>
              <div className="flex gap-2">
                {(['distribute', 'recall'] as const).map((d) => (
                  <label
                    key={d}
                    className={`flex flex-1 cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm ${direction === d ? 'border-primary bg-primary/5 text-primary' : 'border-border'}`}
                  >
                    <input
                      type="radio"
                      name="direction"
                      className="sr-only"
                      checked={direction === d}
                      onChange={() => setDirection(d)}
                    />
                    {d === 'distribute' ? (
                      <ArrowUpRight className="h-4 w-4" aria-hidden />
                    ) : (
                      <ArrowDownLeft className="h-4 w-4" aria-hidden />
                    )}
                    {t(d === 'distribute' ? 'g.netf.distribute' : 'g.netf.recall')}
                  </label>
                ))}
              </div>
            </fieldset>
            <Field
              label={t('g.cash.amount')}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              dir="ltr"
              hint={
                chosen?.balances
                  ? t('g.netf.subFloat', { float: chosen.balances.float })
                  : undefined
              }
              error={guard.error ? errorText(guard.error) : null}
            />
            <div className="flex items-end">
              <Button type="submit" loading={guard.busy} disabled={!isAmount(amount) || !sub}>
                {t(direction === 'distribute' ? 'g.netf.distributeAction' : 'g.netf.recallAction')}
              </Button>
            </div>
          </form>
          {done && (
            <Notice
              tone={done.status === 'posted' ? 'success' : 'warning'}
              className="mt-3"
              title={t('g.netf.done', { amount: done.amount })}
            />
          )}
        </Panel>
      )}
      {sub && (
        <Panel
          title={t('g.netf.history', { name: chosen?.businessName ?? chosen?.agentCode ?? '' })}
        >
          <DataTable
            caption={t('g.netf.history', { name: chosen?.businessName ?? '' })}
            columns={columns}
            rows={subTx.data?.data}
            rowKey={(r) => r.id}
            loading={subTx.isLoading}
            error={subTx.error}
            onRetry={() => void subTx.refetch()}
            empty={<p className="text-sm text-muted">{t('g.tx.none')}</p>}
          />
        </Panel>
      )}
      {guard.dialog}
    </>
  );
}

export default function AgentNetworkFloatPage() {
  const t = useT();
  return (
    <GPage
      title={t('g.netf.title')}
      description={t('g.netf.intro')}
      back={{ href: '/a/network', label: t('g.agent.nav.network') }}
    >
      <Suspense>
        <DistributeFloat />
      </Suspense>
    </GPage>
  );
}
