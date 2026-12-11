'use client';

import Link from 'next/link';
import { KeyRound, Laptop, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { GPage, Panel } from '@/components/growth/ui';

const RULES = ['g.sec.rule1', 'g.sec.rule2', 'g.sec.rule3', 'g.sec.rule4', 'g.sec.rule5'] as const;

/**
 * Agent #14 — security at the counter. The agent signs in with their own
 * FinFusion account, so password, two-step and devices live on the account's
 * security pages; this page links there and sets out the counter's rules:
 * a customer's code is theirs to read out, never the agent's to ask for early.
 */
export default function AgentSecurityPage() {
  const t = useT();
  return (
    <GPage title={t('g.sec.title')} description={t('g.sec.intro')} wide={false}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Link
          href="/settings/security"
          className="flex items-start gap-3 rounded-xl border border-border bg-surface p-4 hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <KeyRound className="mt-0.5 h-5 w-5 text-primary" aria-hidden />
          <span>
            <span className="block font-semibold">{t('g.sec.account')}</span>
            <span className="text-sm text-muted">{t('g.sec.accountHint')}</span>
          </span>
        </Link>
        <Link
          href="/settings/devices"
          className="flex items-start gap-3 rounded-xl border border-border bg-surface p-4 hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <Laptop className="mt-0.5 h-5 w-5 text-primary" aria-hidden />
          <span>
            <span className="block font-semibold">{t('g.sec.devices')}</span>
            <span className="text-sm text-muted">{t('g.sec.devicesHint')}</span>
          </span>
        </Link>
      </div>
      <Panel title={t('g.sec.rules')}>
        <ul className="space-y-3">
          {RULES.map((k) => (
            <li key={k} className="flex items-start gap-2 text-sm">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
              <span>{t(k as MessageKey)}</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title={t('g.sec.fraud')}>
        <p className="flex items-start gap-2 text-sm text-muted">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />{' '}
          {t('g.sec.fraudBody')}
        </p>
      </Panel>
    </GPage>
  );
}
