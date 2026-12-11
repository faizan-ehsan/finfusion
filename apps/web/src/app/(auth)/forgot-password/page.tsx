'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Mail, ArrowLeft } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';

/**
 * Web #7 — ask for a reset code. The answer is the same whether or not an
 * account exists (anti-enumeration), so the screen says "if an account exists".
 */
export default function ForgotPasswordPage() {
  const t = useT();
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const address = email.trim().toLowerCase();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      await api.post('/auth/forgot-password', { email: address }, false);
    } catch {
      // Deliberately the same screen on failure: telling "no such account"
      // apart from "sent" is the enumeration this page exists to avoid.
    } finally {
      setSent(true);
      setLoading(false);
    }
  }

  return (
    <AuthShell title={t('a.forgot.title')} subtitle={t('a.forgot.subtitle')}>
      {sent ? (
        <div className="space-y-5 text-center">
          <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-success/10 text-success">
            <Mail className="h-7 w-7" aria-hidden />
          </div>
          <p className="text-sm text-muted" role="status">
            {t('a.forgot.sent', { email: address })}
          </p>
          <Button block onClick={() => router.push(`/reset-password?email=${encodeURIComponent(address)}`)}>
            {t('a.forgot.haveCode')}
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-5">
          <Field
            label={t('a.field.email')}
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            leftIcon={<Mail className="h-4 w-4" />}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            dir="ltr"
            required
          />
          <Button type="submit" block size="lg" loading={loading}>
            {t('a.forgot.submit')}
          </Button>
        </form>
      )}
      <p className="mt-6 text-center text-sm">
        <Link href="/login" className="inline-flex items-center gap-1 text-primary hover:underline">
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t('a.backToSignIn')}
        </Link>
      </p>
    </AuthShell>
  );
}
