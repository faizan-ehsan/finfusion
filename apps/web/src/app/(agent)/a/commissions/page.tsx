'use client';

import { useQuery } from '@tanstack/react-query';
import { Coins, TrendingUp } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import { agentsApi, type CommissionRow } from '@/lib/growth-api';
import { CommissionTable } from '@/components/growth/widgets';
import {
  BarChart,
  GPage,
  Kpi,
  KpiGrid,
  LoadMore,
  Money,
  Panel,
  usePaged,
} from '@/components/growth/ui';

/** Agent #7 — what the counter has earned: today, the week, a 30-day projection, by kind, and each operation's share. */
export default function AgentCommissionsPage() {
  const t = useT();
  const { locale } = useDirection();
  const first = useQuery({
    queryKey: ['agent-commissions-summary'],
    queryFn: () => agentsApi.commissions(),
  });
  const reports = useQuery({
    queryKey: ['agent-reports', 30],
    queryFn: () => agentsApi.reports(30),
  });
  const list = usePaged<CommissionRow>((cursor) => agentsApi.commissions(cursor), []);
  const s = first.data?.summary;
  const fmt = new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-PK', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Karachi',
  });


  return (
    <GPage title={t('g.comm.title')} description={t('g.comm.intro')}>
      {s && (
        <KpiGrid>
          <Kpi
            label={t('g.comm.allTime')}
            value={<Money value={s.allTime} asset="PKR" />}
            icon={Coins}
            tone="success"
          />
          <Kpi label={t('g.comm.last7')} value={<Money value={s.last7Days} asset="PKR" />} />
          <Kpi
            label={t('g.comm.projected')}
            value={<Money value={s.projected30Days} asset="PKR" />}
            hint={t('g.comm.projectedHint')}
            icon={TrendingUp}
          />
          <Kpi
            label={t('g.comm.split')}
            value={<Money value={s.breakdown.cashOut} asset="PKR" />}
            hint={t('g.comm.splitHint', {
              cashIn: s.breakdown.cashIn,
              network: s.breakdown.network,
            })}
          />
        </KpiGrid>
      )}
      {reports.data && (
        <Panel title={t('g.comm.chart')}>
          <BarChart
            caption={t('g.comm.chart')}
            labelHeader={t('g.day')}
            valueHeader={t('g.comm.earned')}
            bars={reports.data.series.map((d) => ({
              label: fmt.format(new Date(`${d.day}T12:00:00+05:00`)),
              value: Number(d.commission),
              display: `${d.commission} PKR`,
            }))}
          />
        </Panel>
      )}
      <Panel title={t('g.comm.list')}>
        <CommissionTable rows={list.rows} loading={list.loading} error={list.error} onRetry={() => void list.reload()} />
        <LoadMore
          hasMore={list.hasMore}
          loading={list.loading}
          onMore={() => void list.more()}
          shown={list.rows?.length ?? 0}
        />
      </Panel>
    </GPage>
  );
}
