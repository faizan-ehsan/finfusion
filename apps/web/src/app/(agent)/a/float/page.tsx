'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { agentsApi, type AgentTx } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DataTable,
  DateText,
  GPage,
  GStatus,
  Money,
  Notice,
  Panel,
  isAmount,
  useErrorText,
  useGuardedAction,
  type Column,
} from '@/components/growth/ui';
import { FloatCard } from '@/components/growth/agent-widgets';
import { useAgent } from '@/components/growth/agent-shell';

/**
 * Agent #3 — Float: the e-money the agent holds to serve cash-ins, a top-up
 * from the agent's own wallet (S31, step-up), and every float movement —
 * top-ups, a super-agent's distributions and recalls, and settlements.
 */
export default function AgentFloatPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const { agent, refresh } = useAgent();
  const [amount, setAmount] = useState('');
  const [done, setDone] = useState<AgentTx | null>(null);
  const guard = useGuardedAction(t('g.float.stepUpReason'));
  const dash = useQuery({ queryKey: ['agent-dashboard'], queryFn: () => agentsApi.dashboard() });
  const moves = useQuery({
    queryKey: ['agent-float-moves'],
    queryFn: () => agentsApi.transactions({}),
  });
  const rows = (moves.data?.data ?? []).filter(
    (r) => r.kind.startsWith('float') || r.kind === 'settlement',
  );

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
      cell: (r) => (
        <Money
          value={`${r.direction === 'in' ? '+' : '−'}${r.amount}`}
          asset="PKR"
          className={r.direction === 'in' ? 'text-success' : ''}
        />
      ),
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
    <GPage title={t('g.float.title')} description={t('g.float.intro')}>
      {dash.data && (
        <div className="grid gap-4 sm:grid-cols-2">
          <FloatCard float={dash.data.float} commission={dash.data.commission} />
          <Panel title={t('g.float.topUp')} description={t('g.float.topUpHint')}>
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void guard.run(async () => {
                  const tx = await agentsApi.topUp(amount.trim(), {});
                  setDone(tx);
                  setAmount('');
                  refresh();
                  await qc.invalidateQueries({ queryKey: ['agent-dashboard'] });
                  await qc.invalidateQueries({ queryKey: ['agent-float-moves'] });
                });
              }}
            >
              <Field
                label={t('g.cash.amount')}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                inputMode="decimal"
                dir="ltr"
                leftIcon={<Wallet className="h-4 w-4" />}
                error={guard.error ? errorText(guard.error) : null}
              />
              <Button
                type="submit"
                loading={guard.busy}
                disabled={!isAmount(amount) || agent?.status !== 'approved'}
              >
                {t('g.float.topUpAction')}
              </Button>
            </form>
            {done && (
              <Notice
                tone={done.status === 'posted' ? 'success' : 'warning'}
                className="mt-3"
                title={t(done.status === 'posted' ? 'g.float.topUpDone' : 'g.float.topUpPending', {
                  amount: done.amount,
                })}
              />
            )}
          </Panel>
        </div>
      )}
      {dash.data?.lowFloat && (
        <Notice tone="warning" title={t('g.alert.low_float')}>
          {t('g.alert.low_float.body')}
        </Notice>
      )}
      {dash.error && <ApiErrorNotice error={dash.error} onRetry={() => void dash.refetch()} />}
      <Panel title={t('g.float.moves')}>
        <DataTable
          caption={t('g.float.moves')}
          columns={columns}
          rows={moves.data ? rows : undefined}
          rowKey={(r) => r.id}
          loading={moves.isLoading}
          error={moves.error}
          onRetry={() => void moves.refetch()}
          empty={<p className="text-sm text-muted">{t('g.tx.none')}</p>}
        />
      </Panel>
      {guard.dialog}
    </GPage>
  );
}
