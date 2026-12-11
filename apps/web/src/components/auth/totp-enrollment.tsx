'use client';

import { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/ui/button';
import { OtpInput } from '@/components/ui/otp-input';
import { api, ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';

/**
 * Enrol an authenticator app: start, scan (QR + manual key), confirm with a
 * code. On success the service answers the ten recovery codes, which the
 * caller shows with `RecoveryCodesCard` — they are returned once and never
 * again. Used by `/setup/2fa` (web #6) and the security page (#106).
 */
export function TotpEnrollment({ onEnabled }: { onEnabled: (recoveryCodes: string[]) => void }) {
  const t = useT();
  const [stage, setStage] = useState<'idle' | 'scan'>('idle');
  const [uri, setUri] = useState('');
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function begin() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ secret: string; otpauthUri: string }>('/mfa/totp/setup');
      setUri(r.otpauthUri);
      setSecret(r.secret);
      setStage('scan');
    } catch {
      setError(t('a.setup2fa.startFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ recoveryCodes: string[] }>('/mfa/totp/confirm', { token: code });
      setSecret('');
      onEnabled(r.recoveryCodes ?? []);
    } catch (e) {
      setError(e instanceof ApiError && e.status >= 500 ? t('a.setup2fa.startFailed') : t('a.setup2fa.wrong'));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  if (stage === 'idle') {
    return (
      <div className="space-y-3">
        <Button variant="outline" loading={busy} onClick={begin}>
          {t('a.setup2fa.start')}
        </Button>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">{t('a.setup2fa.scan')}</p>
      <div className="mx-auto w-fit rounded-md bg-white p-4" role="img" aria-label={t('a.setup2fa.qrAlt')}>
        <QRCodeSVG value={uri} size={168} />
      </div>
      <p className="text-center">
        <code
          dir="ltr"
          className="inline-block select-all break-all rounded bg-surface-2 px-2 py-1 font-mono text-xs text-text"
        >
          {secret.replace(/(.{4})/g, '$1 ').trim()}
        </code>
      </p>
      <p className="text-sm text-muted">{t('a.setup2fa.enterCode')}</p>
      <OtpInput value={code} onChange={setCode} error={!!error} />
      {error && (
        <p role="alert" className="text-center text-sm text-danger">
          {error}
        </p>
      )}
      <Button block loading={busy} disabled={code.length < 6} onClick={confirm}>
        {t('a.setup2fa.confirm')}
      </Button>
    </div>
  );
}
