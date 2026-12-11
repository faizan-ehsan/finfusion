'use client';

import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Flame, Gift, Share2, Sparkles, Ticket, Trophy, XCircle } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import {
  rewardsApi,
  type CampaignCard as CampaignCardData,
  type CommissionRow,
  type Mission,
  type ReferralOverview,
  type RewardsHub,
} from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  BarChart,
  CopyLabeled,
  DataTable,
  DateText,
  Money,
  Panel,
  Progress,
  useErrorText,
  type Column,
} from '@/components/growth/ui';

/*
 * The reusable growth components P07's UI Requirements and the screens docs
 * name — PointsCard, CampaignCard, MissionProgress, CommissionTable and the
 * rewards chart here; the loan, statement, referral and agent ones beside them
 * in `loan-widgets.tsx` and `agent-widgets.tsx`. Each was first written inline
 * in its page (P7.6); the Phase 7 audit lifted them out so a page is the
 * composition of named parts the documents can point at.
 */

/** Web #57 "PointsCard": the balance, what it is worth, and how far from the first redemption. */
export function PointsCard({ points }: { points: RewardsHub['points'] }) {
  const t = useT();
  return (
    <section className="rounded-2xl bg-gradient-brand p-6 text-white shadow-e2" aria-label={t('g.rw.points')}>
      <div className="flex items-center gap-2 text-sm opacity-85">
        <Sparkles className="h-4 w-4" aria-hidden /> {t('g.rw.points')}
      </div>
      <p className="mt-1 font-display text-4xl font-bold tabular-nums">
        <bdi dir="ltr">{points.balance.toLocaleString('en-PK')}</bdi>
      </p>
      <p className="text-sm opacity-85">{t('g.rw.worth', { value: points.value })}</p>
      <p className="mt-1 text-xs opacity-75">{t('g.rw.rule')}</p>
      {!points.redeemable && (
        <div className="mt-4 max-w-sm">
          <Progress value={points.balance} max={points.minRedeem} label={t('g.rw.toRedeem', { min: points.minRedeem })} />
          <p className="mt-1 text-xs opacity-80">{t('g.rw.toRedeem', { min: points.minRedeem })}</p>
        </div>
      )}
    </section>
  );
}

/** Web #57 / admin #52 "CampaignCard": one campaign as a customer sees it — name, rule, end date. */
export function CampaignCard({ campaign: c }: { campaign: CampaignCardData }) {
  const t = useT();
  return (
    <div className="flex items-start gap-2 rounded-xl border border-border p-4">
      <Gift className="mt-0.5 h-5 w-5 text-accent" aria-hidden />
      <div className="min-w-0">
        <p className="font-semibold">
          <bdi>{c.name}</bdi>
        </p>
        {c.description && (
          <p className="text-sm text-muted">
            <bdi>{c.description}</bdi>
          </p>
        )}
        {c.kind === 'cashback' && c.percent !== null && (
          <p className="mt-1 text-xs font-medium text-success">
            {t('g.rw.cashbackRule', {
              percent: c.percent,
              max: c.maxPerGrant ?? '—',
              category: c.category ? t(`g.cat.${c.category}` as MessageKey) : t('g.all'),
            })}
          </p>
        )}
        {c.endsAt && (
          <p className="mt-1 text-xs text-muted">
            {t('g.rw.endsOn')} <DateText iso={c.endsAt} />
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * M07 §2 "Charts: … rewards earned" — what cashback, referrals, promo codes
 * and missions paid, day by day, refreshed every half minute so a cashback
 * that lands while the page is open shows up (M07 §3: "rewards … progress
 * live"). The bars are also a table for screen readers (`BarChart`).
 */
export function RewardsChart({ days = 30 }: { days?: number }) {
  const t = useT();
  const { locale } = useDirection();
  const q = useQuery({
    queryKey: ['rewards-series', days],
    queryFn: () => rewardsApi.series(days),
    refetchInterval: 30_000,
  });
  const fmt = new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-PK', { day: 'numeric', month: 'short', timeZone: 'Asia/Karachi' });
  if (!q.data) return null;
  return (
    <Panel title={t('g.rw.chart')} description={t('g.rw.chartHint', { days: q.data.days, total: q.data.totals.earned, points: q.data.totals.points })}>
      <BarChart
        caption={t('g.rw.chart')}
        labelHeader={t('g.day')}
        valueHeader={t('g.rw.chartValue')}
        bars={q.data.series.map((d) => ({
          label: fmt.format(new Date(`${d.day}T12:00:00+05:00`)),
          value: Number(d.total),
          display: `${d.total} PKR · ${t('g.ms.rewardPoints', { points: d.points })}`,
        }))}
      />
    </Panel>
  );
}

/** Web #57/#58 "MissionProgress": one mission — the task, the bar, the streak, the prize and its claim. */
export function MissionProgress({
  mission: m,
  claiming,
  onClaim,
  message,
}: {
  mission: Mission;
  claiming: boolean;
  onClaim: () => void;
  message?: { ok: boolean; text: string };
}) {
  const t = useT();
  return (
    <div className="rounded-xl border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-semibold">
            {m.claimed ? <CheckCircle2 className="h-4 w-4 text-success" aria-hidden /> : <Trophy className="h-4 w-4 text-accent" aria-hidden />}
            <bdi>{m.title}</bdi>
          </p>
          <p className="text-sm text-muted">
            <bdi>{m.description}</bdi>
          </p>
        </div>
        <span className="rounded-full bg-accent/12 px-2.5 py-1 text-xs font-semibold text-accent">
          {m.reward.kind === 'points'
            ? t('g.ms.rewardPoints', { points: m.reward.points ?? 0 })
            : t('g.ms.rewardCash', { amount: m.reward.amount ?? '0.00' })}
        </span>
      </div>
      <div className="mt-3">
        <Progress value={m.progress} max={m.target} label={t('g.ms.progress', { progress: m.progress, target: m.target })} />
        <div className="mt-1 flex flex-wrap justify-between gap-2 text-xs text-muted">
          <span>
            {t('g.ms.progress', { progress: Math.min(m.progress, m.target), target: m.target })} · {t(`g.ms.metric.${m.metric}` as MessageKey)}
          </span>
          <span className="flex items-center gap-3">
            {m.streak > 0 && (
              <span className="inline-flex items-center gap-1 text-warning">
                <Flame className="h-3.5 w-3.5" aria-hidden /> {t('g.ms.streak', { weeks: m.streak })}
              </span>
            )}
            {m.resetsAt && (
              <span>
                {t('g.ms.resets')} <DateText iso={m.resetsAt} />
              </span>
            )}
          </span>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {m.claimable && (
          <Button size="sm" variant="gradient" loading={claiming} onClick={onClaim}>
            {t('g.ms.claim')}
          </Button>
        )}
        {m.claimed && <span className="text-sm font-medium text-success">{t('g.ms.done')}</span>}
        {message && (
          <span role={message.ok ? 'status' : 'alert'} className={message.ok ? 'text-sm text-success' : 'text-sm text-danger'}>
            {message.text}
          </span>
        )}
      </div>
    </div>
  );
}

/** Agent #7 "CommissionTable": each operation's commission — kind, own or network, amount, what was earned, when. */
export function CommissionTable({
  rows,
  loading,
  error,
  onRetry,
  footer,
}: {
  rows: CommissionRow[] | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  footer?: ReactNode;
}) {
  const t = useT();
  const columns: Array<Column<CommissionRow>> = [
    { key: 'kind', header: t('g.tx.col.kind'), cell: (r) => t(`g.tx.kind.${r.kind}` as MessageKey) },
    {
      key: 'source',
      header: t('g.comm.source'),
      cell: (r) =>
        r.source === 'own' ? (
          t('g.comm.own')
        ) : (
          <span>
            {t('g.comm.network')} · <bdi>{r.servedBy?.businessName ?? r.servedBy?.agentCode}</bdi>
          </span>
        ),
    },
    { key: 'amount', header: t('g.tx.col.amount'), align: 'end', hideBelow: 'sm', cell: (r) => <Money value={r.amount} asset="PKR" /> },
    { key: 'earned', header: t('g.comm.earned'), align: 'end', cell: (r) => <Money value={r.earned} asset="PKR" className="text-success" strong /> },
    { key: 'when', header: t('g.tx.col.when'), hideBelow: 'md', cell: (r) => <DateText iso={r.createdAt} time /> },
  ];
  return (
    <>
      <DataTable
        caption={t('g.comm.list')}
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        loading={loading}
        error={error}
        onRetry={onRetry}
        empty={<p className="text-sm text-muted">{t('g.comm.none')}</p>}
      />
      {footer}
    </>
  );
}

/** Web #59 "ReferralInvite": your code and link, to copy or share. */
export function ReferralInvite({ referral: r }: { referral: ReferralOverview }) {
  const t = useT();
  const share = async () => {
    const text = t('g.ref.shareText', { code: r.code, amount: r.friendReward });
    if (typeof navigator.share === 'function') {
      await navigator.share({ title: t('g.ref.title'), text, url: r.link }).catch(() => undefined);
    } else {
      await navigator.clipboard.writeText(`${text} ${r.link}`).catch(() => undefined);
    }
  };
  return (
    <section className="rounded-2xl bg-gradient-brand p-6 text-white shadow-e2" aria-label={t('g.ref.yourCode')}>
      <p className="text-sm opacity-85">{t('g.ref.yourCode')}</p>
      <p className="mt-1 font-display text-3xl font-bold tracking-widest">
        <bdi dir="ltr">{r.code}</bdi>
      </p>
      <p className="mt-1 break-all text-xs opacity-80">
        <bdi dir="ltr">{r.link}</bdi>
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <CopyLabeled value={r.code} label={t('g.ref.copyCode')} className="bg-white/15 hover:bg-white/25" />
        <CopyLabeled value={r.link} label={t('g.ref.copyLink')} className="bg-white/15 hover:bg-white/25" />
        <button
          type="button"
          onClick={() => void share()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-white/15 px-3 py-1.5 text-sm font-semibold hover:bg-white/25"
        >
          <Share2 className="h-4 w-4" aria-hidden /> {t('g.ref.share')}
        </button>
      </div>
    </section>
  );
}

/** Web #59 "TierProgress": Rs 200 / 300 / 500 a friend, and which tier the next friend lands in. */
export function TierProgress({ referral: r }: { referral: ReferralOverview }) {
  const t = useT();
  return (
    <ol className="grid gap-2 sm:grid-cols-3">
      {r.tiers.map((tier) => {
        const reached = r.rewardedCount >= tier.from - 1;
        const current = r.rewardedCount + 1 >= tier.from && (tier.to === null || r.rewardedCount + 1 <= tier.to);
        return (
          <li
            key={tier.from}
            className={`rounded-xl border p-3 ${current ? 'border-primary bg-primary/5' : reached ? 'border-success/40' : 'border-border'}`}
            aria-current={current ? 'step' : undefined}
          >
            <p className="text-xs text-muted">
              {tier.to === null ? t('g.ref.tierOpen', { from: tier.from }) : t('g.ref.tierRange', { from: tier.from, to: tier.to })}
            </p>
            <p className="mt-0.5 font-display text-lg font-bold">
              <Money value={tier.amount} asset="PKR" />
            </p>
            <p className="text-xs text-muted">{t('g.ref.perFriend')}</p>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Web #60 "RedeemField": type a promo code and redeem it — applied, or why not
 * (wrong, expired, used up, too many tries: the server's abuse limits).
 */
export function RedeemField() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setResult(null);
          rewardsApi
            .redeemPromo(code.trim())
            .then(async (g) => {
              setResult({ ok: true, text: t('g.promo.applied', { amount: g.amount }) });
              setCode('');
              await qc.invalidateQueries({ queryKey: ['promo-history'] });
              await qc.invalidateQueries({ queryKey: ['rewards-hub'] });
            })
            .catch((err: unknown) => setResult({ ok: false, text: errorText(err) }))
            .finally(() => setBusy(false));
        }}
      >
        <div className="min-w-[14rem] flex-1">
          <Field
            label={t('g.promo.code')}
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            dir="ltr"
            autoCapitalize="characters"
            leftIcon={<Ticket className="h-4 w-4" />}
            hint={t('g.promo.limits')}
          />
        </div>
        <Button type="submit" loading={busy} disabled={code.trim().length < 3}>
          {t('g.promo.redeem')}
        </Button>
      </form>
      {result && (
        <p
          role={result.ok ? 'status' : 'alert'}
          className={`mt-3 inline-flex items-center gap-1.5 text-sm ${result.ok ? 'text-success' : 'text-danger'}`}
        >
          {result.ok ? <CheckCircle2 className="h-4 w-4" aria-hidden /> : <XCircle className="h-4 w-4" aria-hidden />} {result.text}
        </p>
      )}
    </>
  );
}
