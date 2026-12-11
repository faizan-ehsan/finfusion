'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Gift, Sparkles, Ticket, Trophy, Users } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { rewardsApi, type GrantView, type PointsView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DateText,
  GStatus,
  LoadMore,
  Money,
  Notice,
  Panel,
  Tabs,
  UPage,
  usePaged,
  useErrorText,
} from '@/components/growth/ui';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { CampaignCard, PointsCard, RewardsChart } from '@/components/growth/widgets';

/**
 * Web #57 — the rewards hub: the points balance and what it is worth, redeem
 * (from 500 points), what cashback, referrals, promo codes and missions have
 * paid, the campaigns running now, and the history of both.
 */
export default function RewardsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  // Refreshed every half minute: a cashback that lands while the page is open shows up (M07 §3, "live").
  const hub = useQuery({ queryKey: ['rewards-hub'], queryFn: () => rewardsApi.hub(), refetchInterval: 30_000 });
  const [tab, setTab] = useState<'grants' | 'points'>('grants');
  const [points, setPoints] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const grants = usePaged<GrantView>((c) => rewardsApi.grants(c), []);
  const history = usePaged<PointsView>((c) => rewardsApi.points(c), []);
  const h = hub.data;

  const redeem = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await rewardsApi.redeem(Number(points));
      setMsg({
        ok: true,
        text: t('g.rw.redeemed', { points: Math.abs(r.points), value: r.value }),
      });
      setPoints('');
      await qc.invalidateQueries({ queryKey: ['rewards-hub'] });
      void history.reload();
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <UPage title={t('g.rw.title')} description={t('g.rw.intro')}>
      {hub.error && <ApiErrorNotice error={hub.error} onRetry={() => void hub.refetch()} />}
      {!h && !hub.error && <RowSkeleton rows={4} />}
      {h && (
        <>
          <PointsCard points={h.points} />

          {h.points.redeemable && (
            <Panel
              title={t('g.rw.redeem')}
              description={t('g.rw.redeemHint', { min: h.points.minRedeem })}
            >
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void redeem();
                }}
              >
                <div className="w-40">
                  <Field
                    label={t('g.rw.pointsToRedeem')}
                    value={points}
                    onChange={(e) => setPoints(e.target.value.replace(/\D/g, ''))}
                    inputMode="numeric"
                    dir="ltr"
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setPoints(String(h.points.balance))}
                >
                  {t('g.rw.all')}
                </Button>
                <Button
                  type="submit"
                  loading={busy}
                  disabled={
                    Number(points) < h.points.minRedeem || Number(points) > h.points.balance
                  }
                >
                  {t('g.rw.redeemAction', { value: (Number(points || 0) / 10).toFixed(2) })}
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
          )}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(['cashback', 'referrals', 'promo', 'missions'] as const).map((k) => (
              <div key={k} className="rounded-xl border border-border bg-surface p-3">
                <p className="text-xs text-muted">{t(`g.rw.earned.${k}` as MessageKey)}</p>
                <p className="mt-0.5 font-semibold tabular-nums">
                  <Money value={h.earned[k]} asset="PKR" />
                </p>
              </div>
            ))}
          </div>

          <RewardsChart />

          <nav className="grid gap-2 sm:grid-cols-3" aria-label={t('g.rw.more')}>
            {[
              { href: '/rewards/missions', icon: Trophy, label: 'g.rw.missions' },
              { href: '/referrals', icon: Users, label: 'g.rw.referrals' },
              { href: '/promo', icon: Ticket, label: 'g.rw.promo' },
            ].map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className="flex items-center gap-3 rounded-xl border border-border bg-surface p-3 text-sm font-semibold hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <l.icon className="h-5 w-5 text-primary" aria-hidden />
                <span className="flex-1">{t(l.label as MessageKey)}</span>
                <ChevronRight className="h-4 w-4 text-muted rtl:rotate-180" aria-hidden />
              </Link>
            ))}
          </nav>

          <Panel title={t('g.rw.campaigns')}>
            {h.campaigns.length === 0 ? (
              <p className="text-sm text-muted">{t('g.rw.noCampaigns')}</p>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {h.campaigns.map((c) => (
                  <li key={c.code}>
                    <CampaignCard campaign={c} />
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title={t('g.rw.history')}>
            <Tabs
              label={t('g.rw.history')}
              tabs={[
                { id: 'grants', label: t('g.rw.grants') },
                { id: 'points', label: t('g.rw.pointsHistory') },
              ]}
              value={tab}
              onChange={setTab}
            />
            <div className="mt-4">
              {tab === 'grants' ? (
                <>
                  {grants.error && (
                    <ApiErrorNotice error={grants.error} onRetry={() => void grants.reload()} />
                  )}
                  {grants.rows && grants.rows.length === 0 && (
                    <EmptyState
                      icon={Gift}
                      title={t('g.rw.noGrants')}
                      body={t('g.rw.noGrantsHint')}
                    />
                  )}
                  <ul className="divide-y divide-border">
                    {(grants.rows ?? []).map((g) => (
                      <li key={g.id} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-sm font-medium">
                            {t(`g.grant.${g.kind}` as MessageKey)}
                          </p>
                          <p className="truncate text-xs text-muted">
                            <bdi>{g.description}</bdi> · <DateText iso={g.createdAt} />
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Money value={`+${g.amount}`} asset="PKR" className="text-success" />
                          {g.status !== 'posted' && <GStatus status={g.status} />}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <LoadMore
                    hasMore={grants.hasMore}
                    loading={grants.loading}
                    onMore={() => void grants.more()}
                    shown={grants.rows?.length ?? 0}
                  />
                </>
              ) : (
                <>
                  {history.rows && history.rows.length === 0 && (
                    <EmptyState icon={Sparkles} title={t('g.rw.noPoints')} body={t('g.rw.rule')} />
                  )}
                  <ul className="divide-y divide-border">
                    {(history.rows ?? []).map((p) => (
                      <li key={p.id} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-sm font-medium">
                            {t(p.kind === 'earn' ? 'g.rw.earn' : 'g.rw.spend')}
                          </p>
                          <p className="truncate text-xs text-muted">
                            <bdi>{p.description}</bdi> · <DateText iso={p.createdAt} />
                          </p>
                        </div>
                        <span
                          className={
                            p.points > 0
                              ? 'text-sm font-semibold text-success'
                              : 'text-sm font-semibold'
                          }
                        >
                          <bdi dir="ltr">{p.points > 0 ? `+${p.points}` : p.points}</bdi>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <LoadMore
                    hasMore={history.hasMore}
                    loading={history.loading}
                    onMore={() => void history.more()}
                    shown={history.rows?.length ?? 0}
                  />
                </>
              )}
            </div>
          </Panel>
          {h.recent.length === 0 && h.campaigns.length > 0 && (
            <Notice tone="info" title={t('g.rw.startTitle')}>
              {t('g.rw.startBody')}
            </Notice>
          )}
        </>
      )}
    </UPage>
  );
}
