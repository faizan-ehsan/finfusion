'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { MailCheck } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { OtpInput } from '@/components/ui/otp-input';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

/**
 * Web #4 — confirm the email or phone given at sign-up, then go on to secure
 * the account (#5). The channel follows the destination: a phone number is
 * texted, an address is emailed.
 */
function VerifyInner() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const dest = params.get('dest') ?? '';
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendIn, setResendIn] = useState(30);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setTimeout(() => setResendIn((n) => n - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  async function verify() {
    setError(null);
    setLoading(true);
    try {
      await api.post('/otp/verify', { destination: dest, purpose: 'signup_verify', code }, false);
      router.push('/setup/password');
    } catch {
      setError(t('a.otp.failed'));
      setCode('');
    } finally {
      setLoading(false);
    }
  }

  async function resend() {
    setError(null);
    try {
      await api.post(
        '/otp/request',
        { destination: dest, channel: dest.includes('@') ? 'email' : 'sms', purpose: 'signup_verify' },
        false,
      );
      setResendIn(30);
    } catch {
      setError(t('a.otp.resendFailed'));
    }
  }

  return (
    <AuthShell
      title={t('a.otp.title')}
      subtitle={dest ? t('a.otp.subtitleTo', { destination: dest }) : t('a.otp.subtitle')}
    >
      <div className="space-y-6">
        <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-primary/10 text-primary">
          <MailCheck className="h-7 w-7" aria-hidden />
        </div>
        <OtpInput value={code} onChange={setCode} error={!!error} />
        {error && (
          <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-center text-sm text-danger">
            {error}
          </div>
        )}
        <Button block size="lg" loading={loading} disabled={code.length < 6} onClick={verify}>
          {t('a.otp.verify')}
        </Button>
        <p className="text-center text-sm text-muted" aria-live="polite">
          {t('a.otp.notGot')}{' '}
          {resendIn > 0 ? (
            <span>{t('a.otp.resendIn', { seconds: resendIn })}</span>
          ) : (
            <button onClick={resend} className="font-medium text-primary hover:underline">
              {t('a.otp.resend')}
            </button>
          )}
        </p>
        <p className="text-center text-xs text-muted">
          <Link href="/home" className="hover:underline">
            {t('a.otp.skip')}
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}

export default function VerifyOtpPage() {
  return (
    <Suspense fallback={null}>
      <VerifyInner />
    </Suspense>
  );
}
