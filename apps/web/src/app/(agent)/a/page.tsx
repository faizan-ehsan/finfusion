'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Coins } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { agentsApi } from '@/lib/growth-api';
import {
  ApiErrorNotice,
  DateText,
  GPage,
  GStatus,
  Kpi,
  KpiGrid,
  Money,
  Notice,
  Panel,
} from '@/components/growth/ui';
import { RowSkeleton } from '@/components/pay/shared';
import { useAgent } from '@/components/growth/agent-shell';
import { FloatCard } from '@/components/growth/agent-widgets';

/** Agent #2 — the day at a glance: float, today's cash-in and cash-out, commission, alerts. FloatCard and KPIs. */
export default function AgentHomePage() {
  const t = useT();
  const { agent } = useAgent();
  const q = useQuery({
    queryKey: ['agent-dashboard'],
    queryFn: () => agentsApi.dashboard(),
    refetchInterval: 15_000,
  });
  const d = q.data;
  return (
    <GPage title={t('g.dash.title')} description={t('g.dash.intro')}>
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {!d && !q.error && <RowSkeleton rows={4} />}
      {d && (
        <>
          <FloatCard float={d.float} commission={d.commission} actions />
          {d.alerts.map((a) => (
            <Notice
              key={a.kind}
              tone={a.kind === 'suspended' ? 'danger' : 'warning'}
              title={t(`g.alert.${a.kind}` as MessageKey)}
            >
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4" aria-hidden />{' '}
                {t(`g.alert.${a.kind}.body` as MessageKey)}
              </span>
            </Notice>
          ))}
          <KpiGrid>
            <Kpi
              label={t('g.dash.cashInToday')}
              value={<Money value={d.today.cashIn.amount} asset="PKR" />}
              hint={t('g.dash.ops', { count: d.today.cashIn.count })}
              icon={ArrowDownToLine}
            />
            <Kpi
              label={t('g.dash.cashOutToday')}
              value={<Money value={d.today.cashOut.amount} asset="PKR" />}
              hint={t('g.dash.ops', { count: d.today.cashOut.count })}
              icon={ArrowUpFromLine}
            />
            <Kpi
              label={t('g.dash.commissionToday')}
              value={<Money value={d.today.commission} asset="PKR" />}
              icon={Coins}
              tone="success"
            />
            <Kpi
              label={t('g.dash.kind')}
              value={t(`g.kind.${agent?.kind ?? 'agent'}` as MessageKey)}
              hint={<bdi dir="ltr">{d.agentCode}</bdi>}
            />
          </KpiGrid>
          <Panel
            title={t('g.dash.recent')}
            actions={
              <Link href="/a/transactions" className="text-sm font-semibold text-primary">
                {t('g.seeAll')}
              </Link>
            }
          >
            {d.recent.length === 0 ? (
              <p className="text-sm text-muted">{t('g.tx.none')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {d.recent.map((r) => (
                  <li
                    key={r.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2.5"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        {t(`g.tx.kind.${r.kind}` as MessageKey)}
                      </p>
                      <p className="text-xs text-muted">
                        {r.customerLabel ? <bdi>{r.customerLabel}</bdi> : null}{' '}
                        <DateText iso={r.createdAt} relative />
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Money
                        value={`${r.direction === 'in' ? '+' : '−'}${r.amount}`}
                        asset="PKR"
                        className={r.direction === 'in' ? 'text-success' : ''}
                      />
                      <GStatus status={r.status} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>
      )}
    </GPage>
  );
}
