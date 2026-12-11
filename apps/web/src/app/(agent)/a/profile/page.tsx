'use client';

import Link from 'next/link';
import { useT, type MessageKey } from '@/lib/i18n';
import {
  CopyButton,
  DateText,
  DefinitionList,
  GPage,
  GStatus,
  Mono,
  Panel,
} from '@/components/growth/ui';
import { QrDisplay } from '@/components/pay/qr-display';
import { useAgent } from '@/components/growth/agent-shell';

/** Agent #13 — the counter's identity: its agent code and the QR customers scan, the shop, its network. */
export default function AgentProfilePage() {
  const t = useT();
  const { agent } = useAgent();
  if (!agent) return null;
  return (
    <GPage
      title={t('g.prof.title')}
      description={t('g.prof.intro')}
      badge={<GStatus status={agent.status} />}
    >
      <div className="grid gap-4 lg:grid-cols-[auto,1fr]">
        <Panel title={t('g.prof.qr')}>
          <div className="flex flex-col items-center gap-3">
            <div className="rounded-2xl bg-white p-3">
              <QrDisplay
                value={agent.qrPayload}
                size={208}
                label={t('g.prof.qrLabel', { code: agent.agentCode })}
              />
            </div>
            <p className="font-display text-2xl font-bold tracking-widest">
              <bdi dir="ltr">{agent.agentCode}</bdi>
            </p>
            <CopyButton value={agent.agentCode} label={t('g.prof.copyCode')} />
            <p className="max-w-xs text-center text-xs text-muted">{t('g.prof.qrHint')}</p>
          </div>
        </Panel>
        <Panel title={t('g.prof.shop')}>
          <DefinitionList
            items={[
              { label: t('g.onboard.businessName'), value: <bdi>{agent.businessName ?? '—'}</bdi> },
              {
                label: t('g.onboard.kind'),
                value: t(`g.kind.${agent.kind ?? agent.requestedKind}` as MessageKey),
              },
              { label: t('g.onboard.address'), value: <bdi>{agent.shopAddress ?? '—'}</bdi> },
              { label: t('g.onboard.city'), value: <bdi>{agent.city ?? '—'}</bdi> },
              { label: t('g.onboard.phone'), value: <bdi dir="ltr">{agent.phone ?? '—'}</bdi> },
              {
                label: t('g.prof.network'),
                value: agent.parent ? (
                  <span>
                    <bdi>{agent.parent.businessName ?? agent.parent.agentCode}</bdi> ·{' '}
                    <Mono>{agent.parent.agentCode}</Mono>
                  </span>
                ) : (
                  t('g.prof.independent')
                ),
              },
              {
                label: t('g.prof.subAgents'),
                value: agent.subAgentCount,
                hidden: agent.kind !== 'super_agent',
              },
              { label: t('g.prof.approved'), value: <DateText iso={agent.decidedAt} /> },
            ]}
          />
          <p className="mt-4 text-xs text-muted">{t('g.prof.changeHint')}</p>
        </Panel>
        {/* Agent #13 "bank/payout": where settled money lands. */}
        <Panel title={t('g.prof.payout')}>
          <p className="text-sm text-muted">{t('g.prof.payoutBody')}</p>
          <Link href="/a/settlement" className="mt-3 inline-block text-sm font-semibold text-primary">
            {t('g.prof.payoutAction')}
          </Link>
        </Panel>
      </div>
    </GPage>
  );
}
