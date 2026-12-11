'use client';

import { useState } from 'react';
import { ShieldCheck, KeyRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { OtpInput } from '@/components/ui/otp-input';
import { Field } from '@/components/ui/field';
import { completeMfa, mfaErrorKey, type MfaChallenge as Challenge, type TokenPair } from '@/lib/auth-flow';
import { useT } from '@/lib/i18n';

/**
 * The second step of a two-step sign-in: an authenticator code, or one of the
 * recovery codes, and "remember this device".
 *
 * Shared by the user app's login and the operator console's, so both complete
 * the same challenge the same way. The challenge token lives in the parent's
 * state only — it is never put in a URL or in storage — and is single-use on
 * the server.
 */
export function MfaChallenge({
  challenge,
  onSignedIn,
  onStartOver,
  initialCode = '',
}: {
  challenge: Challenge;
  onSignedIn: (tokens: TokenPair) => void;
  onStartOver: () => void;
  /** A code the operator already typed beside their password. */
  initialCode?: string;
}) {
  const t = useT();
  const [mode, setMode] = useState<'totp' | 'recovery'>('totp');
  const [code, setCode] = useState(initialCode);
  const [recovery, setRecovery] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const canUseRecovery = challenge.methods.includes('recovery_code');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const tokens = await completeMfa({
        mfaToken: challenge.mfaToken,
        ...(mode === 'totp' ? { code } : { recoveryCode: recovery.trim() }),
        rememberDevice: remember,
      });
      onSignedIn(tokens);
    } catch (err) {
      const key = mfaErrorKey(err);
      setExpired(key === 'a.mfa.expired');
      setError(t(key));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  const ready = mode === 'totp' ? code.length === 6 : recovery.trim().length >= 8;

  return (
    <form onSubmit={submit} className="space-y-5" aria-labelledby="mfa-title">
      <div className="flex items-start gap-3 rounded-lg border border-primary/25 bg-primary/8 p-4">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
        <div>
          <h2 id="mfa-title" className="font-semibold text-text">
            {t('a.mfa.title')}
          </h2>
          <p className="mt-0.5 text-sm text-muted">
            {mode === 'totp' ? t('a.mfa.subtitle') : t('a.mfa.recoverySubtitle')}
          </p>
        </div>
      </div>

      {mode === 'totp' ? (
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-text">{t('a.mfa.codeLabel')}</p>
          <OtpInput value={code} onChange={setCode} error={!!error} />
        </div>
      ) : (
        <Field
          label={t('a.mfa.recoveryLabel')}
          value={recovery}
          onChange={(e) => setRecovery(e.target.value.toUpperCase())}
          placeholder={t('a.mfa.recoveryPlaceholder')}
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          leftIcon={<KeyRound className="h-4 w-4" />}
          maxLength={12}
        />
      )}

      <label className="flex cursor-pointer items-start gap-2.5 text-sm text-text">
        <input
          type="checkbox"
          checked={remember}
          onChange={(e) => setRemember(e.target.checked)}
          className="mt-0.5 h-4 w-4 accent-primary"
        />
        <span>
          {t('a.mfa.remember')}
          <span className="block text-xs text-muted">{t('a.mfa.rememberHint')}</span>
        </span>
      </label>

      {error && (
        <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </div>
      )}

      {expired ? (
        <Button type="button" block size="lg" onClick={onStartOver}>
          {t('a.mfa.startOver')}
        </Button>
      ) : (
        <Button type="submit" block size="lg" loading={busy} disabled={!ready}>
          {t('a.mfa.verify')}
        </Button>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        {canUseRecovery && (
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => {
              setMode(mode === 'totp' ? 'recovery' : 'totp');
              setError(null);
            }}
          >
            {mode === 'totp' ? t('a.mfa.useRecovery') : t('a.mfa.useCode')}
          </button>
        )}
        <button type="button" className="text-muted hover:text-text hover:underline" onClick={onStartOver}>
          {t('a.backToSignIn')}
        </button>
      </div>
    </form>
  );
}
