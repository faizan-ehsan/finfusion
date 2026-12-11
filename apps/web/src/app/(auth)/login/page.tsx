'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AtSign, Lock, Eye, EyeOff, KeyRound } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { MfaChallenge } from '@/components/auth/mfa-challenge';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { passkeySignIn, passkeysSupported } from '@/lib/webauthn';
import { signIn, signInErrorKey, type MfaChallenge as Challenge, type TokenPair } from '@/lib/auth-flow';
import { useAuth } from '@/stores/auth';
import { nextFromLocation } from '@/lib/next-path';
import { useT } from '@/lib/i18n';

/**
 * Web #2 — sign in with email or phone and a password, or a passkey; then, when
 * the account has two-step sign-in on, the authenticator or recovery code
 * (`MfaChallenge`), with "remember this device".
 */
export default function LoginPage() {
  const t = useT();
  const router = useRouter();
  const setSession = useAuth((s) => s.setSession);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pkLoading, setPkLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  // Decided after mount, not during render: the server has no `window`, so it
  // rendered no passkey button while the browser's first render did, and React
  // threw away the page's markup over the mismatch (#418, found by the Phase 0–7
  // screen sweep). The setup and security pages already did it this way.
  const [passkeys, setPasskeys] = useState(false);
  useEffect(() => setPasskeys(passkeysSupported()), []);

  function signedIn(tokens: TokenPair) {
    setSession(null, tokens);
    router.push(nextFromLocation());
  }

  async function onPasskey() {
    const email = identifier.trim().toLowerCase();
    if (!email.includes('@')) {
      setError(t('a.login.passkeyNeedsEmail'));
      return;
    }
    setError(null);
    setPkLoading(true);
    try {
      signedIn(await passkeySignIn(email));
    } catch {
      setError(t('a.login.passkeyFailed'));
    } finally {
      setPkLoading(false);
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const result = await signIn(identifier, password);
      if (result.kind === 'mfa') {
        setChallenge(result.challenge);
      } else {
        signedIn(result.tokens);
      }
    } catch (err) {
      setError(t(signInErrorKey(err)));
    } finally {
      // The password has done its job either way: a second step never needs it.
      setPassword('');
      setLoading(false);
    }
  }

  if (challenge) {
    return (
      <AuthShell title={t('a.login.title')} subtitle={t('a.login.subtitle')}>
        <MfaChallenge challenge={challenge} onSignedIn={signedIn} onStartOver={() => setChallenge(null)} />
      </AuthShell>
    );
  }

  return (
    <AuthShell title={t('a.login.title')} subtitle={t('a.login.subtitle')}>
      <form onSubmit={onSubmit} className="space-y-5">
        <Field
          label={t('a.field.emailOrPhone')}
          type="text"
          inputMode="email"
          autoComplete="username"
          placeholder="you@example.com"
          hint={t('a.field.emailOrPhoneHint')}
          leftIcon={<AtSign className="h-4 w-4" />}
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
          dir="ltr"
          required
        />
        <Field
          label={t('a.field.password')}
          type={show ? 'text' : 'password'}
          autoComplete="current-password"
          placeholder="••••••••••"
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
        <div className="flex justify-end">
          <Link href="/forgot-password" className="text-sm text-primary hover:underline">
            {t('a.login.forgot')}
          </Link>
        </div>
        {error && (
          <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </div>
        )}
        <Button type="submit" block size="lg" loading={loading}>
          {t('a.login.submit')}
        </Button>

        {passkeys && (
          <>
            <div className="flex items-center gap-3 py-1">
              <span className="h-px flex-1 bg-border" />
              <span className="text-xs text-muted">{t('a.or')}</span>
              <span className="h-px flex-1 bg-border" />
            </div>
            <Button type="button" block size="lg" variant="outline" loading={pkLoading} onClick={onPasskey}>
              <KeyRound className="h-4 w-4" /> {t('a.login.passkey')}
            </Button>
          </>
        )}
      </form>

      <p className="mt-6 text-center text-sm text-muted">
        {t('a.login.new')}{' '}
        <Link href="/signup" className="font-medium text-primary hover:underline">
          {t('a.login.create')}
        </Link>
      </p>
    </AuthShell>
  );
}
