'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, CreditCard, BookOpen, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { KycShell, KycLoading, TierBadge, useUsd } from '@/components/kyc/kyc-parts';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { kycApi, rememberIdType, rememberedIdType, useKyc, type IdType, type KycTier } from '@/lib/kyc';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * Web #9 — verification intro: choose the ID, choose the level, see what it
 * needs and what it unlocks, then start — or resume the case already open.
 */
export default function KycIntroPage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { tiers, view, error } = useKyc();
  const [idType, setIdType] = useState<IdType>('cnic');
  const [tier, setTier] = useState<KycTier>('tier1');
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const usd = useUsd();

  useEffect(() => setIdType(rememberedIdType()), []);

  if (!ready || (!tiers && !error)) return <KycShell step={0}><KycLoading /></KycShell>;

  const open = view && (view.status === 'draft' || view.status === 'more_info') ? view : null;
  const finished = view && !open ? view : null;
  const choices = (tiers ?? []).filter((x) => x.tier === 'tier1' || x.tier === 'tier2');
  const chosen = choices.find((x) => x.tier === tier);

  async function start() {
    setBusy(true);
    setFail(null);
    rememberIdType(idType);
    try {
      if (!open || open.targetTier !== tier) await kycApi.start(tier);
      router.push('/kyc/documents');
    } catch {
      setFail(t('s.kyc.err.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KycShell step={0}>
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-bold text-text">{t('s.kyc.title')}</h1>
          <p className="mt-1 text-sm text-muted">{t('s.kyc.intro')}</p>
          {finished && (
            <p className="mt-3 text-sm text-text">
              {t(`s.kyc.status.${finished.status}` as MessageKey)} · <TierBadge tier={finished.targetTier} reached={finished.status === 'approved'} />
            </p>
          )}
        </div>

        <fieldset>
          <legend className="mb-2 text-sm font-medium text-text">{t('s.kyc.idType')}</legend>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { id: 'cnic', icon: CreditCard, label: 's.kyc.idType.cnic', hint: 's.kyc.idType.cnicHint' },
                { id: 'passport', icon: BookOpen, label: 's.kyc.idType.passport', hint: 's.kyc.idType.passportHint' },
              ] as const
            ).map((o) => (
              <button
                key={o.id}
                type="button"
                aria-pressed={idType === o.id}
                onClick={() => setIdType(o.id)}
                className={cn(
                  'rounded-lg border p-3 text-start transition-colors',
                  idType === o.id ? 'border-primary bg-primary/8' : 'border-border hover:bg-surface-2',
                )}
              >
                <o.icon className={cn('h-5 w-5', idType === o.id ? 'text-primary' : 'text-muted')} aria-hidden />
                <span className="mt-1.5 block text-sm font-semibold text-text">{t(o.label)}</span>
                <span className="block text-xs text-muted">{t(o.hint)}</span>
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend className="mb-2 text-sm font-medium text-text">{t('s.kyc.tierPick')}</legend>
          <div className="space-y-2">
            {choices.map((x) => (
              <button
                key={x.tier}
                type="button"
                aria-pressed={tier === x.tier}
                onClick={() => setTier(x.tier)}
                className={cn(
                  'flex w-full items-start justify-between gap-3 rounded-lg border p-3 text-start transition-colors',
                  tier === x.tier ? 'border-primary bg-primary/8' : 'border-border hover:bg-surface-2',
                )}
              >
                <span>
                  <TierBadge tier={x.tier} reached={tier === x.tier} />
                  <span className="mt-1.5 block text-xs text-muted">
                    {x.requiresReview ? t('s.kyc.review.manual') : t('s.kyc.review.auto')}
                  </span>
                </span>
                <span className="text-end text-xs text-text">
                  <span className="block">{t('s.kyc.limitDay', { amount: usd(x.dailyTransferMinor) })}</span>
                  <span className="block text-muted">{t('s.kyc.balanceCap', { amount: usd(x.maxWalletBalanceMinor) })}</span>
                </span>
              </button>
            ))}
          </div>
        </fieldset>

        {chosen && (
          <div className="rounded-lg bg-surface-2 p-4">
            <p className="text-sm font-medium text-text">{t('s.kyc.needs')}</p>
            <ul className="mt-2 space-y-1.5 text-sm text-muted">
              <li className="flex gap-2">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                {t('s.kyc.need.id', { id: t(idType === 'cnic' ? 's.kyc.idType.cnic' : 's.kyc.idType.passport') })}
              </li>
              {chosen.requiredDocuments.includes('proof_of_address') && (
                <li className="flex gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                  {t('s.kyc.need.address')}
                </li>
              )}
              {chosen.requiresLiveness && (
                <li className="flex gap-2">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                  {t('s.kyc.need.selfie')}
                </li>
              )}
            </ul>
          </div>
        )}

        {(fail || error) && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {fail ?? t('s.kyc.err.generic')}
          </p>
        )}

        <Button block size="lg" loading={busy} onClick={start} disabled={!chosen}>
          {open && open.targetTier === tier ? t('s.kyc.resume') : t('s.kyc.start')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
        </Button>
      </div>
    </KycShell>
  );
}
