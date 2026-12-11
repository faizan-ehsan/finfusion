'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import { agentsApi, saveDocument } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import {
  ApiErrorNotice,
  BarChart,
  GPage,
  Kpi,
  KpiGrid,
  Money,
  Panel,
  Tabs,
  useErrorText,
} from '@/components/growth/ui';
import { RowSkeleton } from '@/components/pay/shared';

const RANGES = [7, 30, 90] as const;

/** Agent #12 — the counter's activity by day: cash in, cash out, operations, commission; exported as CSV. */
export default function AgentReportsPage() {
  const t = useT();
  const errorText = useErrorText();
  const { locale } = useDirection();
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const q = useQuery({ queryKey: ['agent-reports', days], queryFn: () => agentsApi.reports(days) });
  const fmt = new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-PK', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Karachi',
  });
  const label = (day: string) => fmt.format(new Date(`${day}T12:00:00+05:00`));
  const r = q.data;

  return (
    <GPage
      title={t('g.rep.title')}
      description={t('g.rep.intro')}
      actions={
        <Button
          variant="outline"
          loading={exporting}
          onClick={() => {
            setExporting(true);
            setError(null);
            agentsApi
              .exportCsv()
              .then((res) => saveDocument(res, 'agent-transactions.csv'))
              .catch((e: unknown) => setError(errorText(e)))
              .finally(() => setExporting(false));
          }}
        >
          <Download className="h-4 w-4" aria-hidden /> {t('g.exportCsv')}
        </Button>
      }
    >
      <Tabs
        label={t('g.rep.range')}
        tabs={RANGES.map((d) => ({ id: String(d), label: t('g.rep.days', { days: d }) }))}
        value={String(days)}
        onChange={(v) => setDays(Number(v) as (typeof RANGES)[number])}
      />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {!r && !q.error && <RowSkeleton rows={4} />}
      {r && (
        <>
          <KpiGrid>
            <Kpi
              label={t('g.agent.nav.cashIn')}
              value={<Money value={r.totals.cashIn} asset="PKR" />}
            />
            <Kpi
              label={t('g.agent.nav.cashOut')}
              value={<Money value={r.totals.cashOut} asset="PKR" />}
            />
            <Kpi label={t('g.rep.operations')} value={r.totals.operations} />
            <Kpi
              label={t('g.agent.nav.commissions')}
              value={<Money value={r.totals.commission} asset="PKR" />}
              tone="success"
            />
          </KpiGrid>
          <Panel title={t('g.rep.cashInChart')}>
            <BarChart
              caption={t('g.rep.cashInChart')}
              labelHeader={t('g.day')}
              valueHeader={t('g.agent.nav.cashIn')}
              bars={r.series.map((d) => ({
                label: label(d.day),
                value: Number(d.cashIn),
                display: `${d.cashIn} PKR`,
              }))}
            />
          </Panel>
          <Panel title={t('g.rep.cashOutChart')}>
            <BarChart
              caption={t('g.rep.cashOutChart')}
              labelHeader={t('g.day')}
              valueHeader={t('g.agent.nav.cashOut')}
              bars={r.series.map((d) => ({
                label: label(d.day),
                value: Number(d.cashOut),
                display: `${d.cashOut} PKR`,
              }))}
            />
          </Panel>
        </>
      )}
    </GPage>
  );
}
