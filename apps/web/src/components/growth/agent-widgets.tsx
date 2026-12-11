'use client';

import Link from 'next/link';
import { ArrowDownToLine, ArrowUpFromLine, Network, Wallet } from 'lucide-react';
import { useT } from '@/lib/i18n';
import type { AgentView } from '@/lib/growth-api';
import { GStatus, Money, Mono } from '@/components/growth/ui';

/*
 * The agent portal's named components (agent app #2 "FloatCard", #10 and
 * admin #50 "AgentTree"), lifted from the pages in the Phase 7 audit.
 */

/** Agent #2/#3 "FloatCard": the float, the commission waiting to be settled, and the counter's three actions. */
export function FloatCard({ float, commission, actions = false }: { float: string; commission: string; actions?: boolean }) {
  const t = useT();
  const link = 'inline-flex items-center gap-1.5 rounded-lg bg-white/15 px-3 py-2 text-sm font-semibold hover:bg-white/25';
  return (
    <section aria-label={t('g.float.card')} className="rounded-2xl bg-gradient-brand p-6 text-white shadow-e2">
      <p className="text-sm opacity-80">{t('g.float.card')}</p>
      <p className="mt-1 font-display text-4xl font-bold tabular-nums">
        <bdi dir="ltr">
          {float} <span className="text-lg opacity-80">PKR</span>
        </bdi>
      </p>
      <p className="mt-1 text-sm opacity-80">{t('g.float.commission', { amount: commission })}</p>
      {actions && (
        <div className="mt-4 flex flex-wrap gap-2">
          <Link href="/a/cash-in" className={link}>
            <ArrowDownToLine className="h-4 w-4" aria-hidden /> {t('g.agent.nav.cashIn')}
          </Link>
          <Link href="/a/cash-out" className={link}>
            <ArrowUpFromLine className="h-4 w-4" aria-hidden /> {t('g.agent.nav.cashOut')}
          </Link>
          <Link href="/a/float" className={link}>
            <Wallet className="h-4 w-4" aria-hidden /> {t('g.float.topUp')}
          </Link>
        </div>
      )}
    </section>
  );
}

/**
 * Agent #10, admin #50/#51 "AgentTree": a super-agent and the sub-agents under
 * it — one level, as the network is (ADR-019) — each with its float and status.
 */
export function AgentTree({
  root,
  subAgents,
  hrefFor,
}: {
  root: Pick<AgentView, 'id' | 'agentCode' | 'businessName' | 'status' | 'balances'>;
  subAgents: AgentView[];
  hrefFor?: (a: Pick<AgentView, 'id'>) => string;
}) {
  const t = useT();
  const node = (a: Pick<AgentView, 'id' | 'agentCode' | 'businessName' | 'status' | 'balances'>) => {
    const label = (
      <>
        <bdi>{a.businessName ?? a.agentCode}</bdi> · <Mono>{a.agentCode}</Mono>
      </>
    );
    return (
      <span className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
        {hrefFor ? (
          <Link href={hrefFor(a)} className="text-sm font-medium text-primary">
            {label}
          </Link>
        ) : (
          <span className="text-sm font-medium">{label}</span>
        )}
        <span className="flex items-center gap-2">
          {a.balances && <Money value={a.balances.float} asset="PKR" className="text-sm" />}
          <GStatus status={a.status} />
        </span>
      </span>
    );
  };
  return (
    <ul role="tree" aria-label={t('g.adm.tree')} className="space-y-2">
      <li role="treeitem" aria-expanded aria-selected={false}>
        <span className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
          <Network className="h-3.5 w-3.5" aria-hidden /> {t('g.tree.superAgent')}
        </span>
        {node(root)}
        {subAgents.length === 0 ? (
          <p className="ms-6 mt-2 text-sm text-muted">{t('g.net.none')}</p>
        ) : (
          <ul role="group" className="ms-6 mt-2 space-y-2 border-s border-border ps-4">
            {subAgents.map((s) => (
              <li key={s.id} role="treeitem" aria-selected={false}>
                {node(s)}
              </li>
            ))}
          </ul>
        )}
      </li>
    </ul>
  );
}
