'use client';

import Link from 'next/link';
import { LifeBuoy } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { GPage, Panel } from '@/components/growth/ui';

const FAQ = ['cashin', 'cashout', 'fees', 'code', 'limits', 'float', 'settle', 'network'] as const;

/** Agent #16 — help: how the counter works, in plain words, and where to go when it does not. */
export default function AgentHelpPage() {
  const t = useT();
  return (
    <GPage title={t('g.help.title')} description={t('g.help.intro')} wide={false}>
      <Panel>
        <div className="divide-y divide-border">
          {FAQ.map((k) => (
            <details key={k} className="group py-3">
              <summary className="cursor-pointer list-none text-sm font-semibold marker:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <span
                  className="me-2 inline-block transition-transform group-open:rotate-90 rtl:group-open:-rotate-90"
                  aria-hidden
                >
                  ›
                </span>
                {t(`g.help.${k}.q` as MessageKey)}
              </summary>
              <p className="mt-2 ps-5 text-sm text-muted">{t(`g.help.${k}.a` as MessageKey)}</p>
            </details>
          ))}
        </div>
      </Panel>
      <Panel title={t('g.help.contact')}>
        <p className="flex items-start gap-2 text-sm text-muted">
          <LifeBuoy className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />{' '}
          {t('g.help.contactBody')}
        </p>
        <Link href="/disputes" className="mt-3 inline-block text-sm font-semibold text-primary">
          {t('g.help.disputes')}
        </Link>
      </Panel>
    </GPage>
  );
}
