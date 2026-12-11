'use client';

import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { api, ApiError, setAccessToken } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';

/**
 * Completes a step-up challenge in place.
 *
 * ## Why this exists
 *
 * Four screens — send, bank transfer, new schedule, request — caught
 * `step_up_required` and then linked the user to `/settings/security`. That page
 * changes a password and enrols an authenticator; it has no way to *complete* a
 * step-up. So a user without TOTP hit an unbreakable loop on their first payment
 * to anyone, which is the single most common thing a new account does.
 *
 * The server was never the problem. `GET /auth/step-up` answers
 * `{ method: 'totp' | 'password' }` and `POST /auth/step-up` accepts whichever
 * it named. The capability existed the whole time; nothing asked for it.
 *
 * ## The server picks the factor, not this component
 *
 * `method` comes from the challenge and is rendered as-is. The auth service
 * decides from `mfaEnabled`, with the explicit intent that "the client does not
 * get to pick the weaker factor" — so this must never offer a password field
 * because it would be easier for the user. It renders what it is told.
 *
 * ## On holding a password in state
 *
 * It lives in component state for exactly as long as the request takes and is
 * cleared in `finally`, including on failure. It is never logged, never put in a
 * URL, and the field is `type="password"` with `autoComplete="current-password"`
 * so a manager can fill it and the browser will not cache it as text.
 *
 * ## Language and contrast
 *
 * It appears in the middle of a payment, including on the hosted checkout, so
 * it speaks the reader's language like the page around it. The field and the
 * error use the theme tokens: the field was `bg-black/20` with a white border,
 * drawn for a dark page only, and the error was `text-red-400`, about 2.8:1 on
 * the light theme — under the 4.5:1 WCAG AA asks of body text.
 */
export function StepUpDialog({
  reason,
  onVerified,
  onCancel,
}: {
  /** Why the user is being asked — shown verbatim, so callers give real context. */
  reason: string;
  /** Called after a successful step-up. The caller retries its own action. */
  onVerified: () => void;
  onCancel: () => void;
}) {
  const [method, setMethod] = useState<'totp' | 'password' | null>(null);
  // An account with TOTP on can step up with a recovery code instead, for the
  // day the phone is not to hand (Phase 0–7 audit; the service always accepted
  // one, nothing offered it).
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    api
      .get<{ method: 'totp' | 'password' }>('/auth/step-up')
      .then((r) => live && setMethod(r.method))
      .catch(() => live && setError(t('stepUp.startFailed')));
    return () => {
      live = false;
    };
    // `t` changes with the language; the challenge does not need asking for again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Focus once the field exists, so the keyboard is already where it is needed.
  useEffect(() => {
    if (method) inputRef.current?.focus();
  }, [method]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!method || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ accessToken: string }>(
        '/auth/step-up',
        method === 'totp'
          ? useRecovery
            ? { recoveryCode: value.trim().toUpperCase() }
            : { totp: value }
          : { password: value },
      );
      // The step-up token *replaces* the access token: it carries the elevated
      // claim the next request needs. Without this the retry sends the old
      // token and is refused again, which reads as "the code did not work".
      setAccessToken(res.accessToken);
      onVerified();
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? method === 'totp'
            ? t('stepUp.totpMismatch')
            : t('stepUp.passwordMismatch')
          : t('stepUp.failed'),
      );
    } finally {
      // Cleared on every path, success or failure — the value has done its job
      // the moment the request returns.
      setValue('');
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-primary/30 bg-primary/8 p-4">
      <div className="flex items-start gap-3">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
        <div className="w-full">
          <p className="font-medium">{t('stepUp.title')}</p>
          <p className="mt-1 text-sm text-muted">{reason}</p>

          {method === null && !error && (
            <p className="mt-3 text-sm text-muted">{t('stepUp.checking')}</p>
          )}

          {method && (
            <form onSubmit={submit} className="mt-3 space-y-3">
              <label className="block text-sm font-medium" htmlFor="step-up-value">
                {method === 'totp'
                  ? useRecovery
                    ? t('a.mfa.recoveryLabel')
                    : t('stepUp.totpLabel')
                  : t('stepUp.passwordLabel')}
              </label>
              <input
                id="step-up-value"
                ref={inputRef}
                value={value}
                onChange={(ev) => setValue(ev.target.value)}
                type={method === 'totp' ? 'text' : 'password'}
                inputMode={method === 'totp' && !useRecovery ? 'numeric' : undefined}
                // A TOTP code is six digits and nothing else. Constraining the
                // field stops the commonest failure — a pasted space — before it
                // becomes a "that code did not match".
                maxLength={method === 'totp' ? (useRecovery ? 12 : 6) : undefined}
                pattern={method === 'totp' && !useRecovery ? '[0-9]{6}' : undefined}
                autoComplete={method === 'totp' ? (useRecovery ? 'off' : 'one-time-code') : 'current-password'}
                dir={method === 'totp' ? 'ltr' : undefined}
                className="w-full rounded-md border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-primary focus-visible:ring-2 focus-visible:ring-primary/40"
                required
              />

              {error && (
                <p role="alert" className="text-sm text-danger">
                  {error}
                </p>
              )}

              <div className="flex gap-2">
                <Button type="submit" disabled={busy || value.length === 0}>
                  {busy ? t('stepUp.verifying') : t('stepUp.verify')}
                </Button>
                <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
                  {t('action.cancel')}
                </Button>
              </div>

              {method === 'totp' && (
                <button
                  type="button"
                  className="text-xs text-primary underline-offset-4 hover:underline"
                  onClick={() => {
                    setUseRecovery((v) => !v);
                    setValue('');
                    setError(null);
                  }}
                >
                  {useRecovery ? t('a.mfa.useCode') : t('a.mfa.useRecovery')}
                </button>
              )}

              {method === 'password' && (
                <p className="text-xs text-muted">
                  {t('stepUp.strongerHint')}{' '}
                  <a href="/settings/security" className="underline underline-offset-4">
                    {t('stepUp.setUp')}
                  </a>{' '}
                  {t('stepUp.afterPayment')}
                </p>
              )}
            </form>
          )}

          {error && !method && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
