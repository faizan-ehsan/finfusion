'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UserPlus, Users } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { rewardsApi } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DateText,
  GStatus,
  Money,
  Panel,
  Stat,
  UPage,
  useErrorText,
} from '@/components/growth/ui';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ReferralInvite, TierProgress } from '@/components/growth/widgets';

/**
 * Web #59 — referrals: the person's code and link, the tiers (Rs 200 / 300 /
 * 500 a friend as more join), what they have earned, the friends invited and
 * whether each has qualified (verified, and a first payment of Rs 500), and
 * entering a friend's code if they were invited.
 */
export default function ReferralsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['referrals'], queryFn: () => rewardsApi.referrals() });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const r = q.data;

  return (
    <UPage title={t('g.ref.title')} back="/rewards" description={t('g.ref.intro')}>
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {!r && !q.error && <RowSkeleton rows={4} />}
      {r && (
        <>
          <ReferralInvite referral={r} />

          <div className="grid gap-3 sm:grid-cols-3">
            <Stat
              label={t('g.ref.earned')}
              value={<Money value={r.earned} asset="PKR" />}
              tone="good"
            />
            <Stat
              label={t('g.ref.rewarded')}
              value={r.rewardedCount}
              hint={t('g.ref.pending', { count: r.pendingCount })}
            />
            <Stat
              label={t('g.ref.next')}
              value={<Money value={r.nextReward} asset="PKR" />}
              hint={t('g.ref.friendGets', { amount: r.friendReward })}
            />
          </div>

          <Panel
            title={t('g.ref.tiers')}
            description={t('g.ref.tiersHint', { amount: r.qualifyingPayment })}
          >
            <TierProgress referral={r} />
          </Panel>

          <Panel title={t('g.ref.invited')}>
            {r.invited.length === 0 ? (
              <EmptyState icon={Users} title={t('g.ref.noneYet')} body={t('g.ref.noneYetHint')} />
            ) : (
              <ul className="divide-y divide-border">
                {r.invited.map((f) => (
                  <li key={f.id} className="flex items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        <bdi>{f.name}</bdi>
                      </p>
                      <p className="text-xs text-muted">
                        {t('g.ref.joined')} <DateText iso={f.joinedAt} />
                      </p>
                    </div>
                    <GStatus status={f.status} />
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {!r.referredBy ? (
            <Panel
              title={t('g.ref.haveCode')}
              description={t('g.ref.haveCodeHint', { amount: r.friendReward })}
            >
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  setBusy(true);
                  setMsg(null);
                  rewardsApi
                    .applyReferral(code.trim())
                    .then(async () => {
                      setMsg({ ok: true, text: t('g.ref.applied') });
                      setCode('');
                      await qc.invalidateQueries({ queryKey: ['referrals'] });
                    })
                    .catch((err: unknown) => setMsg({ ok: false, text: errorText(err) }))
                    .finally(() => setBusy(false));
                }}
              >
                <div className="min-w-[12rem] flex-1">
                  <Field
                    label={t('g.ref.friendCode')}
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    dir="ltr"
                    autoCapitalize="characters"
                  />
                </div>
                <Button type="submit" loading={busy} disabled={code.trim().length < 4}>
                  <UserPlus className="h-4 w-4" aria-hidden /> {t('g.ref.apply')}
                </Button>
              </form>
              {msg && (
                <p
                  role={msg.ok ? 'status' : 'alert'}
                  className={msg.ok ? 'mt-3 text-sm text-success' : 'mt-3 text-sm text-danger'}
                >
                  {msg.text}
                </p>
              )}
            </Panel>
          ) : (
            <p className="text-sm text-muted">
              {t('g.ref.referredBy', { code: r.referredBy.code })}{' '}
              <GStatus status={r.referredBy.status} />
            </p>
          )}
        </>
      )}
    </UPage>
  );
}
