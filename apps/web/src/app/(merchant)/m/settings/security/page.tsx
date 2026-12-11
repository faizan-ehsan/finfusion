'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Laptop, LogOut, ShieldCheck, ShieldAlert } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DateText, LinkButton, Mono, Notice, Panel, PortalPage, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #33 — the security of the account behind this business: whether a
 * second factor protects it (the step-up challenge answers which factor the
 * account has), the devices signed in to it, and what this person's role here
 * allows.
 *
 * The factor itself is enrolled in the personal app's security page — one
 * identity, one place to change how it signs in.
 */
export default function SecuritySettingsPage() {
  const t = useT();
  const errorText = useErrorText();
  const client = useQueryClient();
  const { merchant } = useM();
  const factor = useQuery({ queryKey: ['auth', 'step-up-method'], queryFn: () => merchantApi.stepUpMethod() });
  const sessions = useQuery({ queryKey: ['auth', 'sessions'], queryFn: () => merchantApi.sessionsMine() });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function revoke(id: string) {
    setBusy(id);
    setError(null);
    try {
      await merchantApi.revokeSession(id);
      await client.invalidateQueries({ queryKey: ['auth', 'sessions'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  if (!merchant) return null;
  const mfa = factor.data?.method === 'totp';

  return (
    <PortalPage title={t('m.security.title')} description={t('m.security.subtitle')}>
      <div className="grid gap-6 lg:grid-cols-2">
        <Panel title={t('m.security.factor')}>
          {factor.error ? (
            <ApiErrorNotice error={factor.error} onRetry={() => void factor.refetch()} />
          ) : !factor.data ? (
            <RowSkeleton rows={1} />
          ) : (
            <div className="flex items-start gap-3">
              {mfa ? <ShieldCheck className="mt-0.5 h-6 w-6 text-success" aria-hidden /> : <ShieldAlert className="mt-0.5 h-6 w-6 text-warning" aria-hidden />}
              <div className="space-y-2">
                <p className="font-semibold">{mfa ? t('m.security.mfaOn') : t('m.security.mfaOff')}</p>
                <p className="text-sm text-muted">{mfa ? t('m.security.mfaOnBody') : t('m.security.mfaOffBody')}</p>
                {!mfa && (
                  <LinkButton href="/settings/security" variant="outline">
                    <KeyRound className="h-4 w-4" aria-hidden />
                    {t('m.security.setUp')}
                  </LinkButton>
                )}
              </div>
            </div>
          )}
        </Panel>
        <Panel title={t('m.security.role')} description={t('m.security.roleBody')} actions={<Link href="/m/team" className="text-sm font-medium text-primary hover:underline">{t('m.nav.team')}</Link>}>
          <p className="font-semibold">{t(`m.role.${merchant.role}` as MessageKey)}</p>
          <p className="mt-1 text-sm text-muted">{t(`m.roleDesc.${merchant.role}` as MessageKey)}</p>
          <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={t('m.security.yourPermissions')}>
            {merchant.permissions.map((p) => (
              <li key={p} className="rounded-md bg-surface-2 px-2 py-0.5 text-xs">
                {t(`m.perm.${p}` as MessageKey)}
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <Panel title={t('m.security.sessions')} description={t('m.security.sessionsBody')}>
        {error && <Notice tone="danger" className="mb-3">{error}</Notice>}
        {sessions.error ? (
          <ApiErrorNotice error={sessions.error} onRetry={() => void sessions.refetch()} />
        ) : !sessions.data ? (
          <RowSkeleton rows={3} />
        ) : (
          <ul className="divide-y divide-border">
            {sessions.data.data.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="flex items-start gap-3">
                  <Laptop className="mt-0.5 h-5 w-5 text-muted" aria-hidden />
                  <div className="text-sm">
                    <p className="font-medium">
                      <bdi>{s.userAgent ?? t('m.common.unknown')}</bdi>
                    </p>
                    <p className="text-muted">
                      {s.ip ? <Mono>{s.ip}</Mono> : null} · {t('m.security.lastSeen')} <DateText iso={s.lastSeenAt} relative />
                    </p>
                  </div>
                </div>
                <Button size="sm" variant="ghost" loading={busy === s.id} disabled={busy !== null} onClick={() => void revoke(s.id)} aria-label={t('m.security.signOutAria', { device: s.userAgent ?? '' })}>
                  <LogOut className="h-4 w-4" aria-hidden />
                  {t('m.security.signOut')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </PortalPage>
  );
}
