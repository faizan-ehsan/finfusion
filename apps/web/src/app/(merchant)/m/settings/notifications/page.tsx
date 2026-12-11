'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type AlertPref } from '@/lib/merchant-api';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, Notice, Panel, PortalPage, Switch, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #34 — which business alerts this person receives. Per person, not per
 * business: one teammate turning payment alerts off does not silence them for
 * the owner. The list is only the alerts this person's role can see at all
 * (the service filters by permission), so a cashier is not offered dispute
 * alerts they could never open.
 *
 * Each switch saves on its own, at once — there is no "save" to forget.
 */
export default function AlertSettingsPage() {
  const t = useT();
  const errorText = useErrorText();
  const client = useQueryClient();
  const { id } = useM();
  const q = useQuery({ queryKey: ['m', id, 'prefs'], queryFn: () => merchantApi.prefs(id!), enabled: Boolean(id) });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(p: AlertPref, enabled: boolean) {
    setBusy(p.key);
    setError(null);
    try {
      const next = await merchantApi.setPrefs(id!, { prefs: [{ key: p.key, enabled }] });
      client.setQueryData(['m', id, 'prefs'], next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <PortalPage title={t('m.alertPrefs.title')} description={t('m.alertPrefs.subtitle')}>
      {error && <Notice tone="danger">{error}</Notice>}
      <Panel title={t('m.alertPrefs.inApp')} description={t('m.alertPrefs.inAppBody')}>
        {q.error ? (
          <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
        ) : !q.data ? (
          <RowSkeleton rows={4} />
        ) : q.data.data.length === 0 ? (
          <EmptyState icon={BellRing} title={t('m.alertPrefs.none')} body={t('m.alertPrefs.noneBody')} />
        ) : (
          <ul className="divide-y divide-border">
            {q.data.data.map((p) => {
              const key = `m.alertPref.${p.key}` as MessageKey;
              const label = t(key);
              return (
                <li key={p.key} className="py-3.5">
                  <Switch
                    checked={p.enabled}
                    disabled={busy !== null}
                    onChange={(v) => void toggle(p, v)}
                    label={label === key ? p.label : label}
                    description={p.enabled === p.default ? t('m.alertPrefs.default') : t('m.alertPrefs.changed')}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
      <Notice tone="info">{t('m.alertPrefs.channels')}</Notice>
    </PortalPage>
  );
}
