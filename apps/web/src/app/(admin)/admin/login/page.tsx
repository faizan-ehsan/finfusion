'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { ShieldCheck, Lock, Mail } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Logo } from '@/components/ui/logo';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { MfaChallenge } from '@/components/auth/mfa-challenge';
import { signIn, signInErrorKey, type MfaChallenge as Challenge, type TokenPair } from '@/lib/auth-flow';
import { safeNextPath } from '@/lib/next-path';
import { useAuth } from '@/stores/auth';
import { useT } from '@/lib/i18n';

/**
 * Operator sign-in for the compliance console. Same auth backend as the user
 * app in sandbox. Until the Phase 0–7 audit the "6-digit MFA code" box here was
 * decoration — nothing sent it, and the auth service never asked for a second
 * factor at sign-in. Now an operator with two-step sign-in on is asked for the
 * code by the service, and this page completes the challenge; role-based
 * access and IP restriction are the admin RBAC module (M13).
 */
export default function AdminLoginPage() {
  const t = useT();
  const router = useRouter();
  const { setSession } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<Challenge | null>(null);

  function signedIn(tokens: TokenPair) {
    setSession(null, tokens);
    const next = new URLSearchParams(window.location.search).get('next');
    const target = safeNextPath(next, '/admin');
    router.push(target.startsWith('/admin') ? target : '/admin');
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const result = await signIn(email, password);
      if (result.kind === 'mfa') setChallenge(result.challenge);
      else signedIn(result.tokens);
    } catch (err) {
      setError(t(signInErrorKey(err)));
    } finally {
      setPassword('');
      setLoading(false);
    }
  }

  return (
    <div className="grid min-h-screen place-items-center bg-hero px-4">
      <div className="absolute end-4 top-4 flex items-center gap-2">
        <LanguageToggle />
        <ThemeToggle />
      </div>
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md rounded-xl border border-border bg-surface/80 p-8 shadow-e3 backdrop-blur"
      >
        <div className="mb-6 flex items-center justify-between">
          <Logo />
          <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden /> {t('a.admin.badge')}
          </span>
        </div>
        <h1 className="text-2xl font-bold text-text">{t('a.admin.title')}</h1>
        <p className="mt-1 text-sm text-muted">{t('a.admin.subtitle')}</p>

        {challenge ? (
          <div className="mt-6">
            <MfaChallenge challenge={challenge} onSignedIn={signedIn} onStartOver={() => setChallenge(null)} />
          </div>
        ) : (
          <form onSubmit={submit} className="mt-6 space-y-4">
            <Field
              icon={Mail}
              type="email"
              placeholder={t('a.admin.email')}
              value={email}
              onChange={setEmail}
              autoComplete="email"
            />
            <Field
              icon={Lock}
              type="password"
              placeholder={t('a.field.password')}
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
            />
            <p className="text-xs text-muted">{t('a.admin.mfaNote')}</p>

            {error && (
              <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                {error}
              </p>
            )}

            <Button type="submit" block loading={loading}>
              {t('a.admin.submit')}
            </Button>
          </form>
        )}
      </motion.div>
    </div>
  );
}

function Field({
  icon: Icon,
  type,
  placeholder,
  value,
  onChange,
  autoComplete,
}: {
  icon: typeof Mail;
  type: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete?: string;
}) {
  return (
    <div className="relative">
      <Icon className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden />
      <input
        type={type}
        placeholder={placeholder}
        aria-label={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        required
        className="w-full rounded-md border border-border bg-bg py-2.5 ps-10 pe-3 text-sm text-text outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20"
      />
    </div>
  );
}
