'use client';

import { Suspense, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Lock, Eye, EyeOff, CheckCircle2 } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { OtpInput } from '@/components/ui/otp-input';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

/** Web #8 — the code from the email and a new password. */
function ResetInner() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const email = params.get('email') ?? '';
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await api.post('/auth/reset-password', { email, code, newPassword: password }, false);
      setDone(true);
      setTimeout(() => router.push('/login'), 1800);
    } catch {
      setError(t('a.reset.failed'));
    } finally {
      setLoading(false);
    }
  }

  if (done) {
    return (
      <AuthShell title={t('a.reset.doneTitle')} subtitle={t('a.reset.doneSubtitle')}>
        <div className="space-y-4 text-center">
          <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-success/10 text-success">
            <CheckCircle2 className="h-7 w-7" aria-hidden />
          </div>
          <p className="text-sm text-muted" role="status">
            {t('a.reset.redirecting')}
          </p>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={t('a.reset.title')}
      subtitle={email ? t('a.reset.subtitleTo', { email }) : t('a.reset.subtitle')}
    >
      <form onSubmit={submit} className="space-y-5">
        <div>
          <p className="mb-1.5 block text-sm font-medium text-text">{t('a.reset.code')}</p>
          <OtpInput value={code} onChange={setCode} error={!!error} />
        </div>
        <Field
          label={t('a.field.newPassword')}
          type={show ? 'text' : 'password'}
          autoComplete="new-password"
          placeholder={t('a.field.passwordMin')}
          leftIcon={<Lock className="h-4 w-4" />}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          rightSlot={
            <button
              type="button"
              onClick={() => setShow((v) => !v)}
              className="text-muted hover:text-text"
              aria-label={show ? t('a.field.hidePassword') : t('a.field.showPassword')}
            >
              {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          }
        />
        {error && (
          <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </div>
        )}
        <Button type="submit" block size="lg" loading={loading} disabled={code.length < 6 || password.length < 10}>
          {t('a.reset.submit')}
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted">
        <Link href="/login" className="text-primary hover:underline">
          {t('a.backToSignIn')}
        </Link>
      </p>
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetInner />
    </Suspense>
  );
}
