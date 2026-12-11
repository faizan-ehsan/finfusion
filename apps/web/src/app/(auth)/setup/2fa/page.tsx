'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2 } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { TotpEnrollment } from '@/components/auth/totp-enrollment';
import { RecoveryCodesCard } from '@/components/auth/recovery-codes-card';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { api } from '@/lib/api';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useT } from '@/lib/i18n';

/**
 * Web #6 — turn on two-step sign-in: QR + manual key, verify a code, then the
 * recovery codes, which must be downloaded, printed or copied before the step
 * can be left (screens doc: "force download/print recovery codes").
 *
 * Where it goes next depends on the account type chosen at sign-up (#3): a
 * business account goes on to its business profile (#105), everyone else to
 * identity verification (#9).
 */
export default function SetupTwoFactorPage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  useEffect(() => {
    if (!ready) return;
    api
      .get<{ enabled: boolean }>('/mfa/totp')
      .then((r) => setEnabled(r.enabled))
      .catch(() => setEnabled(false));
  }, [ready]);

  function next() {
    let type: string | null = null;
    try {
      type = sessionStorage.getItem('ff_signup_type');
      sessionStorage.removeItem('ff_signup_type');
    } catch {
      /* no storage: personal is the default */
    }
    router.push(type === 'business' ? '/settings/business?new=1' : '/kyc');
  }

  if (!ready || enabled === null) return <PageLoading />;

  return (
    <AuthShell title={t('a.setup2fa.title')} subtitle={t('a.setup2fa.subtitle')}>
      <p className="mb-4 text-xs font-medium uppercase tracking-wide text-muted">
        {t('a.setup.step', { step: 2, total: 2 })}
      </p>
      <div className="space-y-5">
        {codes ? (
          <RecoveryCodesCard codes={codes} onDone={next} />
        ) : enabled ? (
          <>
            <p role="status" className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/8 px-4 py-3 text-sm font-medium text-success">
              <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('a.setup2fa.already')}
            </p>
            <Button block onClick={next}>
              {t('a.setup.next')}
            </Button>
          </>
        ) : (
          <>
            <TotpEnrollment
              onEnabled={(c) => {
                setEnabled(true);
                setCodes(c);
              }}
            />
            <div className="flex justify-start">
              <button type="button" onClick={next} className="text-sm text-muted hover:text-text hover:underline">
                {t('a.setup.skip')}
              </button>
            </div>
          </>
        )}
        <p className="text-center text-xs text-muted">
          <Link href="/home" className="hover:underline">
            {t('a.otp.skip')}
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}
