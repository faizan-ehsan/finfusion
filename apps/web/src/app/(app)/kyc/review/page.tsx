'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, Clock, XCircle, AlertTriangle, ArrowRight, CircleDashed } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { KycLoading, KycShell, TierBadge } from '@/components/kyc/kyc-parts';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { kycApi, useKyc, type KycStatus } from '@/lib/kyc';
import { useT, type MessageKey } from '@/lib/i18n';
import { ApiError } from '@/lib/api';
import { useFmt } from '@/lib/use-fmt';
import { useAuth } from '@/stores/auth';

const FIELDS = ['fullName', 'documentNumber', 'dateOfBirth', 'expiryDate'] as const;

/**
 * Web #12 — confirm and submit: what the document scan read (the person's own
 * data, from their case), which requirements are met, an explicit "these are
 * mine and correct", then the outcome — approved with the tier it grants, in
 * review, not approved, or more information asked for, with the reason.
 */
export default function KycReviewPage() {
  const t = useT();
  const f = useFmt();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { view, error, reload } = useKyc();
  const refreshSession = useAuth((s) => s.hydrate);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<KycStatus | null>(null);

  if (!ready || (!view && !error)) return <KycShell step={3}><KycLoading /></KycShell>;
  if (!view) {
    return (
      <KycShell step={3}>
        <p className="text-sm text-muted">{t('s.kyc.err.noCase')}</p>
        <Link href="/kyc" className="mt-4 inline-block text-sm text-primary hover:underline">
          {t('s.kyc.start')}
        </Link>
      </KycShell>
    );
  }

  const status: KycStatus = outcome ?? view.status;
  const fields = view.extracted?.find((e) => e.docType === 'cnic_or_passport')?.fields ?? null;
  const present = new Set(view.documents.filter((d) => d.qualityOk).map((d) => d.docType));
  const needed = view.requirements?.documents ?? [];
  const docsOk = needed.every((d) => present.has(d));
  const liveOk = !view.requirements?.requiresLiveness || !!view.livenessPassed;

  async function submit() {
    if (!view) return;
    setBusy(true);
    setFail(null);
    try {
      const r = await kycApi.submit(view.id);
      setOutcome(r.status);
      // An approval changes the tier in the access token; refresh it so limits
      // apply without signing out and in again.
      void refreshSession();
      await reload();
    } catch (e) {
      setFail(e instanceof ApiError && /missing|quality|Liveness/i.test(e.message) ? t('s.kyc.err.missingDocs') : t('s.kyc.err.generic'));
    } finally {
      setBusy(false);
    }
  }

  if (status !== 'draft') {
    const Icon = status === 'approved' ? CheckCircle2 : status === 'in_review' ? Clock : status === 'rejected' ? XCircle : AlertTriangle;
    const tone = status === 'approved' ? 'bg-success/10 text-success' : status === 'in_review' ? 'bg-primary/10 text-primary' : 'bg-warning/12 text-warning';
    return (
      <KycShell step={3}>
        <div className="space-y-4 text-center" role="status">
          <div className={`mx-auto grid h-16 w-16 place-items-center rounded-2xl ${tone}`}>
            <Icon className="h-9 w-9" aria-hidden />
          </div>
          <h1 className="text-xl font-bold text-text">{t(`s.kyc.res.${status}` as MessageKey)}</h1>
          {status === 'approved' && (
            <p className="text-sm text-muted">
              {t('s.kyc.res.approvedBody', { tier: t(`s.tier.${view.targetTier}` as MessageKey) })}
            </p>
          )}
          {status === 'in_review' && <p className="text-sm text-muted">{t('s.kyc.res.in_reviewBody')}</p>}
          {view.reason && (status === 'rejected' || status === 'more_info') && (
            <p className="text-sm text-muted">{t('s.kyc.res.reason', { reason: view.reason })}</p>
          )}
          <div>
            <TierBadge tier={view.targetTier} reached={status === 'approved'} />
          </div>
          {status === 'more_info' ? (
            <Button block onClick={() => router.push('/kyc/documents')}>
              {t('s.kyc.res.again')}
            </Button>
          ) : (
            <Button block onClick={() => router.push(status === 'approved' ? '/home' : '/settings/verification')}>
              {t('s.kyc.res.continue')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
            </Button>
          )}
        </div>
      </KycShell>
    );
  }

  return (
    <KycShell step={3}>
      <div className="space-y-6">
        <div>
          <h1 className="text-lg font-bold text-text">{t('s.kyc.rev.title')}</h1>
          <p className="text-sm text-muted">{t('s.kyc.rev.subtitle')}</p>
        </div>

        {fields && (
          <dl className="divide-y divide-border rounded-lg border border-border">
            {FIELDS.map((k) =>
              fields[k] ? (
                <div key={k} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <dt className="text-sm text-muted">{t(`s.kyc.rev.${k}` as MessageKey)}</dt>
                  <dd className="text-sm font-medium text-text" dir="ltr">
                    {k === 'dateOfBirth' || k === 'expiryDate' ? f.date(fields[k]) : fields[k]}
                  </dd>
                </div>
              ) : null,
            )}
          </dl>
        )}
        <Link href="/kyc/documents" className="inline-block text-sm text-primary hover:underline">
          {t('s.kyc.rev.retakeDoc')}
        </Link>

        <ul className="space-y-2 text-sm">
          <Requirement ok={docsOk} label={t('s.kyc.rev.documents')} />
          {view.requirements?.requiresLiveness && <Requirement ok={liveOk} label={t('s.kyc.rev.liveness')} />}
        </ul>

        <label className="flex cursor-pointer items-start gap-2.5 text-sm text-text">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5 h-4 w-4 accent-primary"
          />
          {t('s.kyc.rev.confirm')}
        </label>

        {fail && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {fail}
          </p>
        )}

        <div className="flex items-center justify-between gap-3">
          <Link href={view.requirements?.requiresLiveness ? '/kyc/selfie' : '/kyc/documents'} className="text-sm text-muted hover:text-text hover:underline">
            {t('action.back')}
          </Link>
          <Button loading={busy} disabled={!confirmed || !docsOk || !liveOk} onClick={() => void submit()}>
            {t('s.kyc.rev.submit')}
          </Button>
        </div>
      </div>
    </KycShell>
  );
}

function Requirement({ ok, label }: { ok: boolean; label: string }) {
  const t = useT();
  return (
    <li className="flex items-center justify-between gap-3 rounded-md bg-surface-2 px-3 py-2">
      <span className="text-text">{label}</span>
      <span className={ok ? 'flex items-center gap-1 text-success' : 'flex items-center gap-1 text-muted'}>
        {ok ? <CheckCircle2 className="h-4 w-4" aria-hidden /> : <CircleDashed className="h-4 w-4" aria-hidden />}
        {ok ? t('s.kyc.rev.done') : t('s.kyc.rev.missing')}
      </span>
    </li>
  );
}
