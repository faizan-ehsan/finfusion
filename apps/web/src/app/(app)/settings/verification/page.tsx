'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { BadgeCheck, Lock, ArrowRight, Clock, FileText, CheckCircle2, AlertTriangle } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Button } from '@/components/ui/button';
import { TierBadge, useUsd } from '@/components/kyc/kyc-parts';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useKyc, type KycTier } from '@/lib/kyc';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

const ORDER: KycTier[] = ['tier0', 'tier1', 'tier2'];
const KNOWN_DOCS = new Set(['cnic_or_passport', 'cnic_back', 'proof_of_address', 'incorporation', 'ubo_declaration', 'director_id']);

/**
 * Web #109 — verification & limits: the tier you hold, what each tier allows
 * (LimitTable), a case in review, your documents' status, and the way up.
 */
export default function VerificationPage() {
  const t = useT();
  const f = useFmt();
  const usd = useUsd();
  const { ready } = useRequireAuth();
  const { tiers, rows, view, error } = useKyc();

  const current: KycTier = useMemo(() => {
    const approved = new Set((rows ?? []).filter((c) => c.status === 'approved' && c.type === 'personal').map((c) => c.targetTier));
    return [...ORDER].reverse().find((x) => x === 'tier0' || approved.has(x)) ?? 'tier0';
  }, [rows]);
  const pending = (rows ?? []).find((c) => c.type === 'personal' && c.status === 'in_review');
  const next = ORDER[ORDER.indexOf(current) + 1];

  if (!ready) return <PageLoading />;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('s.ver.title')} />
      {!tiers && !error ? (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-24 rounded-lg" />
          ))}
        </div>
      ) : (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-3">
            <TierBadge tier={current} reached={current !== 'tier0'} />
            {pending && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold text-primary">
                <Clock className="h-3.5 w-3.5" aria-hidden /> {t('s.ver.pending')}: {t(`s.tier.${pending.targetTier}` as MessageKey)}
              </span>
            )}
          </div>

          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full min-w-[28rem] text-sm">
              <thead className="bg-surface-2 text-xs text-muted">
                <tr>
                  <th scope="col" className="px-4 py-2 text-start font-medium" />
                  <th scope="col" className="px-4 py-2 text-start font-medium">{t('s.ver.daily')}</th>
                  <th scope="col" className="px-4 py-2 text-start font-medium">{t('s.ver.monthly')}</th>
                  <th scope="col" className="px-4 py-2 text-start font-medium">{t('s.ver.balance')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {(tiers ?? [])
                  .filter((x) => ORDER.includes(x.tier))
                  .map((x) => {
                    const reached = ORDER.indexOf(x.tier) <= ORDER.indexOf(current);
                    return (
                      <tr key={x.tier} className={cn(x.tier === current && 'bg-primary/5')}>
                        <th scope="row" className="px-4 py-3 text-start font-medium text-text">
                          <span className="flex items-center gap-2">
                            {reached ? <BadgeCheck className="h-4 w-4 text-success" aria-hidden /> : <Lock className="h-4 w-4 text-muted" aria-hidden />}
                            {t(`s.tier.${x.tier}` as MessageKey)}
                            {x.tier === current && <span className="text-xs text-primary">({t('s.ver.current')})</span>}
                          </span>
                        </th>
                        <td className="px-4 py-3 text-text" dir="ltr">{x.dailyTransferMinor > 0 ? usd(x.dailyTransferMinor) : t('s.ver.none')}</td>
                        <td className="px-4 py-3 text-text" dir="ltr">{x.monthlyTransferMinor > 0 ? usd(x.monthlyTransferMinor) : t('s.ver.none')}</td>
                        <td className="px-4 py-3 text-text" dir="ltr">{usd(x.maxWalletBalanceMinor)}</td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted">{t('s.ver.limitsNote')}</p>

          <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="docs-h">
            <h2 id="docs-h" className="mb-3 flex items-center gap-2 font-medium text-text">
              <FileText className="h-4 w-4 text-primary" aria-hidden /> {t('s.ver.docs')}
            </h2>
            {!view || view.documents.length === 0 ? (
              <p className="text-sm text-muted">{t('s.ver.noDocs')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {view.documents.map((d) => (
                  <li key={`${d.docType}-${d.uploadedAt}`} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <span className="text-text">{t((KNOWN_DOCS.has(d.docType) ? `s.doc.${d.docType}` : 's.doc.other') as MessageKey)}</span>
                    <span className={cn('flex items-center gap-1.5', d.qualityOk ? 'text-success' : 'text-warning')}>
                      {d.qualityOk ? <CheckCircle2 className="h-4 w-4" aria-hidden /> : <AlertTriangle className="h-4 w-4" aria-hidden />}
                      <span className="text-muted">{f.date(d.uploadedAt)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {next && !pending && (
            <Link href="/kyc" className="block">
              <Button block size="lg">
                {current === 'tier0' ? t('s.ver.upgrade') : t('s.ver.upgradeTo', { tier: t(`s.tier.${next}` as MessageKey) })}
                <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
              </Button>
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
