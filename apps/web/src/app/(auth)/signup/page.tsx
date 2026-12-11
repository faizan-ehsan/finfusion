'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AtSign, Lock, Eye, EyeOff, User, Building2, Briefcase } from 'lucide-react';
import { AuthShell } from '@/components/auth/auth-shell';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { api, ApiError } from '@/lib/api';
import { deviceId, identifierBody, passwordScore, type TokenPair } from '@/lib/auth-flow';
import { useAuth } from '@/stores/auth';
import { useT, type MessageKey } from '@/lib/i18n';

type AccountType = 'personal' | 'business' | 'freelancer';

const TYPES: Array<{ id: AccountType; label: MessageKey; hint: MessageKey; icon: typeof User }> = [
  { id: 'personal', label: 'a.signup.personal', hint: 'a.signup.typeHint.personal', icon: User },
  { id: 'business', label: 'a.signup.business', hint: 'a.signup.typeHint.business', icon: Building2 },
  { id: 'freelancer', label: 'a.signup.freelancer', hint: 'a.signup.typeHint.freelancer', icon: Briefcase },
];

/**
 * Web #3 — create an account with an email or a phone, then verify it (#4) and
 * secure it (#5, #6).
 *
 * The account type used to be chosen and then thrown away. It is now carried
 * through the setup steps (`sessionStorage`, this tab only): a business account
 * is taken to create its business profile (#105) once it is secured, which is
 * what "business" means here — a profile under the same login, not a different
 * kind of user (M01 §2).
 */
export default function SignupPage() {
  const t = useT();
  const router = useRouter();
  const setSession = useAuth((s) => s.setSession);
  const [type, setType] = useState<AccountType>('personal');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const score = useMemo(() => passwordScore(password), [password]);
  const current = TYPES.find((x) => x.id === type)!;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (score < 2) {
      setError(t('a.signup.weak'));
      return;
    }
    setLoading(true);
    const id = identifierBody(identifier);
    try {
      const res = await api.post<{ userId: string; tokens: TokenPair }>(
        '/auth/signup',
        { ...id, password, deviceFingerprint: deviceId() },
        false,
      );
      setSession(res.userId, res.tokens);
      try {
        sessionStorage.setItem('ff_signup_type', type);
      } catch {
        /* private mode: the type only steers the last setup step */
      }
      const dest = 'email' in id ? id.email : id.phone;
      router.push(`/verify-otp?dest=${encodeURIComponent(dest)}`);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? t('a.signup.exists')
          : err instanceof ApiError && err.status === 400
            ? err.message
            : t('a.login.failed'),
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthShell title={t('a.signup.title')} subtitle={t('a.signup.subtitle')}>
      <form onSubmit={onSubmit} className="space-y-5">
        <fieldset>
          <legend className="mb-1.5 block text-sm font-medium text-text">{t('a.signup.type')}</legend>
          <div className="grid grid-cols-3 gap-2">
            {TYPES.map((o) => (
              <button
                type="button"
                key={o.id}
                onClick={() => setType(o.id)}
                className={cn(
                  'flex flex-col items-center gap-1.5 rounded-md border p-3 text-xs font-medium transition-all',
                  type === o.id
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border text-muted hover:bg-surface-2',
                )}
                aria-pressed={type === o.id}
              >
                <o.icon className="h-5 w-5" aria-hidden />
                {t(o.label)}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted" aria-live="polite">
            {t(current.hint)}
          </p>
        </fieldset>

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

        <div className="space-y-2">
          <Field
            label={t('a.field.password')}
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
          {password && (
            <div className="flex items-center gap-2">
              <div className="flex h-1.5 flex-1 gap-1" aria-hidden>
                {[0, 1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className={cn(
                      'flex-1 rounded-full transition-colors',
                      i < score
                        ? score <= 1
                          ? 'bg-danger'
                          : score === 2
                            ? 'bg-warning'
                            : 'bg-success'
                        : 'bg-surface-2',
                    )}
                  />
                ))}
              </div>
              <span className="min-w-14 text-end text-xs text-muted" aria-live="polite">
                {t(`a.strength.${score}` as MessageKey)}
              </span>
            </div>
          )}
        </div>

        {error && (
          <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </div>
        )}

        <Button type="submit" block size="lg" loading={loading}>
          {t('a.signup.submit')}
        </Button>
        <p className="text-center text-xs text-muted">
          {t('a.signup.agreePrefix')}{' '}
          <Link href="/legal" className="text-primary hover:underline">
            {t('a.signup.terms')}
          </Link>{' '}
          {t('a.signup.and')}{' '}
          <Link href="/legal" className="text-primary hover:underline">
            {t('a.signup.privacy')}
          </Link>
        </p>
      </form>

      <p className="mt-6 text-center text-sm text-muted">
        {t('a.signup.have')}{' '}
        <Link href="/login" className="font-medium text-primary hover:underline">
          {t('a.signup.signIn')}
        </Link>
      </p>
    </AuthShell>
  );
}
