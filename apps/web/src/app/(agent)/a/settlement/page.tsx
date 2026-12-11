'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Landmark, Scale } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { agentsApi, type SettlementReport } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DataTable,
  DateText,
  DefinitionList,
  GPage,
  GStatus,
  Money,
  Notice,
  Panel,
  Stat,
  useErrorText,
  useGuardedAction,
  type Column,
} from '@/components/growth/ui';
import { RowSkeleton } from '@/components/pay/shared';
import { useAgent } from '@/components/growth/agent-shell';

type Settlement = SettlementReport['settlements'][number];

/**
 * Agent #9 — Settlement (S35): the period since the last settlement, what was
 * earned, a reconciliation of the float and commission against the ledger,
 * and moving commission (and, optionally, float) back to the agent's own
 * wallet. The reconciliation is the server's; this page only shows it.
 */
export default function AgentSettlementPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const { refresh } = useAgent();
  const [float, setFloat] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const guard = useGuardedAction(t('g.settle.stepUpReason'));
  const q = useQuery({ queryKey: ['agent-settlement'], queryFn: () => agentsApi.settlement() });
  const r = q.data;

  const columns: Array<Column<Settlement>> = [
    { key: 'when', header: t('g.tx.col.when'), cell: (s) => <DateText iso={s.createdAt} time /> },
    {
      key: 'comm',
      header: t('g.settle.commissionPart'),
      align: 'end',
      cell: (s) => <Money value={s.commissionPart} asset="PKR" />,
    },
    {
      key: 'float',
      header: t('g.settle.floatPart'),
      align: 'end',
      cell: (s) => <Money value={s.floatPart} asset="PKR" />,
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (s) => <GStatus status={s.status} /> },
  ];

  const nothing = r ? Number(r.settleable.commission) <= 0 && !(Number(float) > 0) : true;

  return (
    <GPage title={t('g.settle.title')} description={t('g.settle.intro')}>
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {!r && !q.error && <RowSkeleton rows={4} />}
      {r && (
        <>
          <Notice
            tone={r.reconciliation.matches ? 'success' : 'danger'}
            title={t(r.reconciliation.matches ? 'g.settle.matches' : 'g.settle.mismatch')}
          >
            <span className="inline-flex items-center gap-1.5">
              <Scale className="h-4 w-4" aria-hidden />
              {t('g.settle.reconBody', {
                float: r.reconciliation.float.ledger,
                commission: r.reconciliation.commission.ledger,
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
              tone="good"
            />
            <Stat
              label={t('g.settle.floatHeld')}
              value={<Money value={r.settleable.float} asset="PKR" />}
            />
            <Stat
              label={t('g.settle.since')}
              value={
                r.period.lastSettlementAt ? (
                  <DateText iso={r.period.lastSettlementAt} />
                ) : (
                  t('g.settle.never')
                )
              }
            />
          </div>
          <Panel title={t('g.settle.activity')}>
            <DefinitionList
              items={[
                {
                  label: t('g.agent.nav.cashIn'),
                  value: (
                    <span>
                      {r.activity.cashIn.count} ·{' '}
                      <Money value={r.activity.cashIn.amount} asset="PKR" />
                    </span>
                  ),
                },
                {
                  label: t('g.agent.nav.cashOut'),
                  value: (
                    <span>
                      {r.activity.cashOut.count} ·{' '}
                      <Money value={r.activity.cashOut.amount} asset="PKR" />
                    </span>
                  ),
                },
                {
                  label: t('g.settle.fees'),
                  value: <Money value={r.activity.cashOut.fees} asset="PKR" />,
                },
                {
                  label: t('g.tx.kind.float_topup'),
                  value: <Money value={r.activity.floatTopUps} asset="PKR" />,
                },
                {
                  label: t('g.settle.floatReceived'),
                  value: <Money value={r.activity.floatReceived} asset="PKR" />,
                },
                {
                  label: t('g.settle.floatGiven'),
                  value: <Money value={r.activity.floatGiven} asset="PKR" />,
                },
              ]}
            />
          </Panel>
          <Panel title={t('g.settle.now')} description={t('g.settle.nowHint')}>
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void guard.run(async () => {
                  const tx = await agentsApi.settle(float.trim(), {});
                  setDone(tx.amount);
                  setFloat('');
                  refresh();
                  await qc.invalidateQueries({ queryKey: ['agent-settlement'] });
                  await qc.invalidateQueries({ queryKey: ['agent-dashboard'] });
                });
              }}
            >
              <Field
                label={t('g.settle.floatToReturn')}
                hint={t('g.settle.floatToReturnHint', { max: r.settleable.float })}
                value={float}
                onChange={(e) => setFloat(e.target.value)}
                inputMode="decimal"
                dir="ltr"
                leftIcon={<Landmark className="h-4 w-4" />}
                error={guard.error ? errorText(guard.error) : null}
              />
              <Button type="submit" loading={guard.busy} disabled={nothing}>
                {t('g.settle.action', { amount: r.settleable.commission })}
              </Button>
            </form>
            {done && (
              <p
                role="status"
                className="mt-3 inline-flex items-center gap-1.5 text-sm text-success"
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden />{' '}
                {t('g.settle.done', { amount: done })}
              </p>
            )}
          </Panel>
          <Panel title={t('g.settle.history')}>
            <DataTable
              caption={t('g.settle.history')}
              columns={columns}
              rows={r.settlements}
              rowKey={(s) => s.id}
              empty={<p className="text-sm text-muted">{t('g.settle.none')}</p>}
            />
          </Panel>
        </>
      )}
      {guard.dialog}
    </GPage>
  );
}
