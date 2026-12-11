'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, KeyRound } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { passkeyRegister, passkeysSupported } from '@/lib/webauthn';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useT } from '@/lib/i18n';

/**
 * Web #5 — set credentials. The password was chosen at sign-up (#3), so this
 * step confirms it and encourages a passkey, which the screens doc asks for
 * ("Notes: encourage passkey"). Skippable: a passkey is the stronger factor,
 * not a condition of having an account.
 */
export default function SetupPasswordPage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const [supported, setSupported] = useState(true);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<'idle' | 'added' | 'failed'>('idle');

  useEffect(() => setSupported(passkeysSupported()), []);

  async function add() {
    setBusy(true);
    try {
      await passkeyRegister();
      setState('added');
    } catch {
      setState('failed');
    } finally {
      setBusy(false);
    }
  }

  if (!ready) return <PageLoading />;

  return (
    <AuthShell title={t('a.setupPw.title')} subtitle={t('a.setupPw.subtitle')}>
      <p className="mb-4 text-xs font-medium uppercase tracking-wide text-muted">
        {t('a.setup.step', { step: 1, total: 2 })}
      </p>
      <div className="space-y-5">
        <div className="flex items-center justify-between gap-3 rounded-lg border border-success/30 bg-success/8 px-4 py-3">
          <span className="flex items-center gap-2 text-sm font-medium text-success">
            <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('a.setupPw.passwordSet')}
          </span>
          <Link href="/settings/security" className="text-sm text-primary hover:underline">
            {t('a.setupPw.change')}
          </Link>
        </div>

        <section className="space-y-3 rounded-lg border border-border bg-surface p-5" aria-labelledby="pk-title">
          <div className="flex items-start gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
              <KeyRound className="h-5 w-5" aria-hidden />
            </span>
            <div>
              <h2 id="pk-title" className="font-semibold text-text">
                {t('a.setupPw.passkeyTitle')}
              </h2>
              <p className="mt-1 text-sm text-muted">{t('a.setupPw.passkeyBody')}</p>
            </div>
          </div>
          {!supported ? (
            <p className="text-sm text-muted">{t('a.setupPw.passkeyUnsupported')}</p>
          ) : state === 'added' ? (
            <p role="status" className="flex items-center gap-2 text-sm font-medium text-success">
              <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('a.setupPw.passkeyAdded')}
            </p>
          ) : (
            <>
              <Button block loading={busy} onClick={add}>
                <KeyRound className="h-4 w-4" aria-hidden /> {t('a.setupPw.passkeyAdd')}
              </Button>
              {state === 'failed' && (
                <p role="alert" className="text-sm text-danger">
                  {t('a.setupPw.passkeyFailed')}
                </p>
              )}
            </>
          )}
        </section>

        <div className="flex items-center justify-between gap-3">
          <Link href="/setup/2fa" className="text-sm text-muted hover:text-text hover:underline">
            {t('a.setup.skip')}
          </Link>
          <Button onClick={() => router.push('/setup/2fa')}>{t('a.setup.next')}</Button>
        </div>
      </div>
    </AuthShell>
  );
}
