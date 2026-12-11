'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowRight, ScanFace } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { KycLoading, KycShell, LivenessCheck } from '@/components/kyc/kyc-parts';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { fileKey, kycApi, useKyc } from '@/lib/kyc';
import { useT } from '@/lib/i18n';

/**
 * Web #11 — the liveness selfie: guided, with the face oval, a result, and
 * retake. The simulated check scores the image; a fail asks for another in
 * better light rather than ending the case.
 */
export default function KycSelfiePage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { view, error } = useKyc();
  const [state, setState] = useState<'empty' | 'checking' | 'pass' | 'fail'>('empty');
  const [fail, setFail] = useState<string | null>(null);

  useEffect(() => {
    if (view?.livenessPassed) setState('pass');
  }, [view]);

  if (!ready || (!view && !error)) return <KycShell step={2}><KycLoading /></KycShell>;
  if (!view) {
    return (
      <KycShell step={2}>
        <p className="text-sm text-muted">{t('s.kyc.err.noCase')}</p>
        <Link href="/kyc" className="mt-4 inline-block text-sm text-primary hover:underline">
          {t('s.kyc.start')}
        </Link>
      </KycShell>
    );
  }

  async function check(file: File) {
    if (!view) return;
    setFail(null);
    setState('checking');
    try {
      const r = await kycApi.liveness(view.id, await fileKey('web-selfie', file));
      setState(r.passed ? 'pass' : 'fail');
    } catch {
      setState('empty');
      setFail(t('s.kyc.err.generic'));
    }
  }

  return (
    <KycShell step={2}>
      <div className="space-y-6">
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <ScanFace className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h1 className="text-lg font-bold text-text">{t('s.kyc.selfie.title')}</h1>
            <p className="text-sm text-muted">{t('s.kyc.selfie.subtitle')}</p>
          </div>
        </div>
        <LivenessCheck state={state} onFile={(f) => void check(f)} />
        {fail && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {fail}
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <Link href="/kyc/documents" className="text-sm text-muted hover:text-text hover:underline">
            {t('action.back')}
          </Link>
          <Button disabled={state !== 'pass'} onClick={() => router.push('/kyc/review')}>
            {t('action.continue')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
          </Button>
        </div>
      </div>
    </KycShell>
  );
}
