'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trophy } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { rewardsApi, type Mission } from '@/lib/growth-api';
import { ApiErrorNotice, UPage, useErrorText } from '@/components/growth/ui';
import { MissionProgress } from '@/components/growth/widgets';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';

/** Web #58 — missions: what to do, how far along, the streak, and the reward to claim once it is done. */
export default function MissionsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  // Progress refreshes while the page is open (M07 §3: mission progress "live").
  const q = useQuery({ queryKey: ['missions'], queryFn: () => rewardsApi.missions(), refetchInterval: 20_000 });
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});

  const claim = async (m: Mission) => {
    setBusy(m.code);
    try {
      await rewardsApi.claim(m.code);
      setMsg((s) => ({ ...s, [m.code]: { ok: true, text: t('g.ms.claimed') } }));
      await qc.invalidateQueries({ queryKey: ['missions'] });
      await qc.invalidateQueries({ queryKey: ['rewards-hub'] });
    } catch (e) {
      setMsg((s) => ({ ...s, [m.code]: { ok: false, text: errorText(e) } }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <UPage title={t('g.ms.title')} back="/rewards" description={t('g.ms.intro')}>
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {q.isLoading && <RowSkeleton rows={3} />}
      {q.data && q.data.data.length === 0 && (
        <EmptyState icon={Trophy} title={t('g.ms.none')} body={t('g.ms.noneHint')} />
      )}
      <ul className="space-y-3">
        {(q.data?.data ?? []).map((m) => (
          <li key={`${m.code}-${m.periodKey}`}>
            <MissionProgress mission={m} claiming={busy === m.code} onClaim={() => void claim(m)} message={msg[m.code]} />
          </li>
        ))}
      </ul>
    </UPage>
  );
}
