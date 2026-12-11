'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, FastForward, Play, RotateCcw, XCircle } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type SubscriptionCycle, type SubscriptionDetail } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, CopyValue, DataTable, DateText, DefinitionList, LinkButton, Modal, Money, Notice, Panel, PortalPage, SelectField, StatusBadge, Switch, TextArea, useErrorText, type Column } from '@/components/merchant/ui';
import { PlanPrice, SubscriptionTimeline, useCadence } from '@/components/merchant/subscriptions';

/**
 * Screen #21 — one subscription: its plan and period, the next charge, the
 * retries if a charge failed, every billing cycle and payment, and what
 * happened when. A plan change takes effect now (prorated) or at the end of the
 * period, as the new plan's rule says unless chosen here; a cancellation ends
 * it now or when the paid period runs out, and the second can be taken back.
 *
 * In test mode the clock can be moved on: "bill the next period now" runs the
 * billing the sandbox would otherwise run in a minute, with the outcome chosen.
 */

type Dialog = null | 'change' | 'cancel' | 'advance';
const ENDED = new Set(['customer', 'merchant', 'dunning', 'incomplete_expired']);

export default function SubscriptionPage() {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id: subId } = useParams<{ id: string }>();
  const { id, mode, can } = useM();
  const q = useMQ(['subscription', subId], (m, md) => merchantApi.subscription(m, md, subId));
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const s = q.data;
  const write = can('subscriptions:write');

  async function act(name: string, fn: () => Promise<unknown>, done: string) {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await client.invalidateQueries({ queryKey: ['m', id] });
      setNotice(done);
      setDialog(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  if (q.error) return <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />;
  if (!s) return <RowSkeleton rows={6} />;

  const live = s.status === 'active' || s.status === 'trialing' || s.status === 'past_due';
  const who = s.customer?.name ?? s.customer?.email ?? t('m.customers.unnamed');

  return (
    <PortalPage
      title={t('m.sub.title', { plan: s.plan.name })}
      description={<bdi>{who}</bdi>}
      perm="subscriptions:read"
      back={{ href: '/m/subscriptions', label: t('m.subs.title') }}
      badge={
        <span className="inline-flex gap-1">
          <StatusBadge status={s.status} />
          {s.cancelAtPeriodEnd && s.status !== 'canceled' && <StatusBadge status="ending" />}
        </span>
      }
      actions={
        write && (
          <>
            {live && (
              <Button size="sm" variant="outline" onClick={() => setDialog('change')}>
                <ArrowRightLeft className="h-4 w-4" aria-hidden />
                {t('m.sub.change')}
              </Button>
            )}
            {s.status === 'past_due' && (
              <Button size="sm" variant="outline" onClick={() => void act('retry', () => merchantApi.retrySubscription(id!, mode, s.id), t('m.sub.retried'))} loading={busy === 'retry'}>
                <RotateCcw className="h-4 w-4" aria-hidden />
                {t('m.sub.retryNow')}
              </Button>
            )}
            {s.cancelAtPeriodEnd && s.status !== 'canceled' && (
              <Button size="sm" variant="outline" onClick={() => void act('resume', () => merchantApi.resumeSubscription(id!, mode, s.id), t('m.sub.resumed'))} loading={busy === 'resume'}>
                <Play className="h-4 w-4" aria-hidden />
                {t('m.sub.resume')}
              </Button>
            )}
            {mode === 'test' && live && (
              <Button size="sm" variant="outline" onClick={() => setDialog('advance')}>
                <FastForward className="h-4 w-4" aria-hidden />
                {t('m.sub.advance')}
              </Button>
            )}
            {(live || s.status === 'incomplete') && !s.cancelAtPeriodEnd && (
              <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDialog('cancel')}>
                <XCircle className="h-4 w-4" aria-hidden />
                {t('m.sub.cancel')}
              </Button>
            )}
          </>
        )
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {error && !dialog && <Notice tone="danger">{error}</Notice>}
      {s.status === 'incomplete' && s.url && (
        <Panel title={t('m.sub.awaiting')} description={t('m.sub.awaitingBody')}>
          <CopyValue label={t('m.sub.acceptLink')} value={s.url} />
          {s.incompleteExpiresAt && (
            <p className="mt-2 text-xs text-muted">
              {t('m.sub.linkExpires')} <DateText iso={s.incompleteExpiresAt} time />
            </p>
          )}
        </Panel>
      )}
      {s.pendingChange && (
        <Notice
          tone="info"
          title={t('m.sub.pendingTitle')}
          action={
            write ? (
              <Button size="sm" variant="ghost" onClick={() => void act('drop', () => merchantApi.dropPendingChange(id!, mode, s.id), t('m.sub.dropped'))} loading={busy === 'drop'}>
                {t('m.sub.keepCurrent')}
              </Button>
            ) : undefined
          }
        >
          {t('m.sub.pendingBody', { plan: s.pendingChange.planName ?? s.plan.name, quantity: s.pendingChange.quantity ?? s.quantity })} <DateText iso={s.currentPeriodEnd} />
        </Notice>
      )}
      {s.cancelAtPeriodEnd && s.status !== 'canceled' && (
        <Notice tone="warning" title={t('m.sub.endingTitle')}>
          {t('m.sub.endingBody')} <DateText iso={s.currentPeriodEnd} />
        </Notice>
      )}
      {s.dunning && (
        <Notice tone="danger" title={t('m.sub.dunningTitle', { amount: s.dunning.amountDue, asset: s.asset })}>
          {s.dunning.lastFailure?.message && (
            <>
              <bdi>{s.dunning.lastFailure.message}</bdi>{' '}
            </>
          )}
          {s.dunning.nextRetryAt ? (
            <>
              {t('m.sub.nextRetry', { n: s.dunning.attempts + 1 })} <DateText iso={s.dunning.nextRetryAt} time />
            </>
          ) : (
            t('m.subs.noMoreRetries')
          )}
        </Notice>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="min-w-0 space-y-6">
          <Panel title={t('m.sub.overview')}>
            <DefinitionList
              items={[
                { label: t('m.subs.plan'), value: <PlanPrice amount={s.plan.amount} asset={s.asset} interval={s.plan.interval} count={s.plan.intervalCount} /> },
                { label: t('m.subs.quantity'), value: <span className="tabular-nums">{s.quantity}</span> },
                { label: t('m.sub.perPeriod'), value: <Money value={s.amount} asset={s.asset} strong /> },
                { label: t('m.sub.period'), value: s.currentPeriodStart ? <><DateText iso={s.currentPeriodStart} /> – <DateText iso={s.currentPeriodEnd} /></> : '—' },
                { label: t('m.sub.trial'), value: <><DateText iso={s.trialStart} /> – <DateText iso={s.trialEnd} /></>, hidden: !s.trialEnd },
                { label: t('m.sub.cyclesPaid'), value: <span className="tabular-nums">{s.cyclesPaid}</span> },
                { label: t('m.sub.balance'), value: <Money value={s.balance} asset={s.asset} />, hidden: s.balance === '0' || /^0(\.0+)?$/.test(s.balance) },
                { label: t('m.sub.started'), value: <DateText iso={s.startedAt} time /> },
                { label: t('m.sub.ended'), value: <DateText iso={s.endedAt} time />, hidden: !s.endedAt },
                { label: t('m.sub.endReason'), value: s.cancelReason ? <bdi>{s.cancelReason}</bdi> : s.endedReason && ENDED.has(s.endedReason) ? t(`m.sub.endedReason.${s.endedReason}` as MessageKey) : '—', hidden: !s.endedAt && !s.cancelReason },
              ]}
            />
          </Panel>
          <Panel title={t('m.sub.cycles')}>
            <Cycles sub={s} />
          </Panel>
          <Panel title={t('m.sub.payments')}>
            {s.payments.length === 0 ? (
              <p className="text-sm text-muted">{t('m.sub.noPayments')}</p>
            ) : (
              <DataTable
                caption={t('m.sub.payments')}
                rows={s.payments}
                rowKey={(p) => p.id}
                href={(p) => `/m/payments/${p.id}`}
                columns={[
                  { key: 'a', header: t('m.common.amount'), cell: (p) => <Money value={p.amount} asset={s.asset} strong /> },
                  { key: 's', header: t('m.common.status'), cell: (p) => <StatusBadge status={p.status} /> },
                  { key: 'f', header: t('m.sub.reason'), cell: (p) => (p.failure?.message ? <bdi className="text-xs">{p.failure.message}</bdi> : '—'), hideBelow: 'md' },
                  { key: 'd', header: t('m.common.date'), cell: (p) => <DateText iso={p.createdAt} time />, align: 'end' },
                ]}
              />
            )}
          </Panel>
          <Panel title={t('m.inv.timeline')}>
            <SubscriptionTimeline entries={s.timeline} asset={s.asset} />
          </Panel>
        </div>
        <div className="space-y-6">
          <Panel title={t('m.sub.next')}>
            {s.upcoming ? (
              <div className="space-y-1">
                <p className="text-2xl font-bold">
                  <Money value={s.upcoming.amount} asset={s.asset} strong />
                </p>
                <p className="text-sm text-muted">
                  {s.upcoming.retry ? t('m.sub.upcomingRetry') : t('m.sub.upcomingOn')} <DateText iso={s.upcoming.at} time />
                </p>
              </div>
            ) : (
              <p className="text-sm text-muted">{t('m.sub.noUpcoming')}</p>
            )}
          </Panel>
          <Panel title={t('m.common.customer')}>
            <p className="text-sm font-medium">
              <bdi>{who}</bdi>
            </p>
            {s.customer?.email && s.customer.name && (
              <p className="text-sm text-muted">
                <bdi dir="ltr">{s.customer.email}</bdi>
              </p>
            )}
            {s.customer && (
              <LinkButton href={`/m/customers?c=${s.customer.id}`} variant="ghost" className="-ms-3 mt-1">
                {t('m.payment.openCustomer')}
              </LinkButton>
            )}
          </Panel>
          <Panel title={t('m.sub.method')}>
            {s.paymentMethod ? (
              <div className="space-y-1 text-sm">
                <p className="font-medium">{s.paymentMethod.card ? `${t('m.method.card')} •••• ${s.paymentMethod.card.last4 ?? ''}` : t('m.method.wallet')}</p>
                <StatusBadge status={s.paymentMethod.status} />
                <p className="text-xs text-muted">
                  {t('m.customers.savedOn')} <DateText iso={s.paymentMethod.createdAt} />
                </p>
              </div>
            ) : (
              <p className="text-sm text-muted">{t('m.sub.noMethod')}</p>
            )}
          </Panel>
        </div>
      </div>

      {dialog === 'change' && <ChangeDialog sub={s} busy={busy === 'change'} error={error} onClose={() => { setDialog(null); setError(null); }} onSubmit={(body) => void act('change', () => merchantApi.changeSubscription(id!, mode, s.id, body), t('m.sub.changed'))} />}
      {dialog === 'cancel' && <CancelDialog sub={s} busy={busy === 'cancel'} error={error} onClose={() => { setDialog(null); setError(null); }} onSubmit={(body) => void act('cancel', () => merchantApi.cancelSubscription(id!, mode, s.id, body), body.atPeriodEnd ? t('m.sub.cancelScheduled') : t('m.sub.canceledNow'))} />}
      {dialog === 'advance' && (
        <Modal
          open
          title={t('m.sub.advanceTitle')}
          description={t('m.sub.advanceBody')}
          onClose={() => {
            setDialog(null);
            setError(null);
          }}
          busy={busy !== null}
          footer={
            <>
              <Button variant="outline" onClick={() => void act('advance-decline', () => merchantApi.testAdvance(id!, s.id, { outcome: 'decline' }), t('m.sub.advanced'))} loading={busy === 'advance-decline'} disabled={busy !== null}>
                {t('m.sub.advanceDecline')}
              </Button>
              <Button onClick={() => void act('advance-succeed', () => merchantApi.testAdvance(id!, s.id, { outcome: 'succeed' }), t('m.sub.advanced'))} loading={busy === 'advance-succeed'} disabled={busy !== null}>
                {t('m.sub.advanceSucceed')}
              </Button>
            </>
          }
        >
          {error && <Notice tone="danger">{error}</Notice>}
        </Modal>
      )}
    </PortalPage>
  );
}

function Cycles({ sub }: { sub: SubscriptionDetail }) {
  const t = useT();
  if (sub.cycles.length === 0) return <p className="text-sm text-muted">{t('m.sub.noCycles')}</p>;
  const columns: Array<Column<SubscriptionCycle>> = [
    { key: 'n', header: '#', cell: (c) => <span className="tabular-nums">{c.number}</span> },
    { key: 'p', header: t('m.sub.period'), cell: (c) => <span className="text-xs"><DateText iso={c.periodStart} /> – <DateText iso={c.periodEnd} /></span> },
    { key: 'k', header: t('m.sub.kind'), cell: (c) => t(c.kind === 'proration' ? 'm.sub.cycleKind.proration' : 'm.sub.cycleKind.cycle'), hideBelow: 'md' },
    { key: 'a', header: t('m.sub.due'), cell: (c) => <Money value={c.amountDue} asset={sub.asset} /> },
    { key: 's', header: t('m.common.status'), cell: (c) => <StatusBadge status={c.status} /> },
    { key: 't', header: t('m.sub.attempts'), cell: (c) => <span className={cn('tabular-nums', c.attempts > 1 && 'text-warning')}>{c.attempts}</span>, align: 'end', hideBelow: 'sm' },
  ];
  return <DataTable caption={t('m.sub.cycles')} columns={columns} rows={[...sub.cycles].sort((a, b) => b.number - a.number)} rowKey={(c) => c.id} />;
}

function ChangeDialog({ sub, busy, error, onClose, onSubmit }: { sub: SubscriptionDetail; busy: boolean; error: string | null; onClose: () => void; onSubmit: (body: { planId?: string; quantity?: number; effective?: 'now' | 'period_end' }) => void }) {
  const t = useT();
  const cadence = useCadence();
  const plans = useMQ(['plans', 'active'], (m, md) => merchantApi.plans(m, md, { limit: 100, active: true }));
  const [planId, setPlanId] = useState(sub.plan.id);
  const [quantity, setQuantity] = useState(String(sub.quantity));
  const [effective, setEffective] = useState<'' | 'now' | 'period_end'>('');
  const sameCurrency = (plans.data?.data ?? []).filter((p) => p.asset === sub.asset);
  const qtyBad = !/^[1-9]\d{0,3}$/.test(quantity) || Number(quantity) > 1000;
  const unchanged = planId === sub.plan.id && Number(quantity) === sub.quantity;
  const target = sameCurrency.find((p) => p.id === planId);

  return (
    <Modal
      open
      wide
      title={t('m.sub.change')}
      description={t('m.sub.changeBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button
            loading={busy}
            disabled={qtyBad || unchanged}
            onClick={() => onSubmit({ planId: planId !== sub.plan.id ? planId : undefined, quantity: Number(quantity) !== sub.quantity ? Number(quantity) : undefined, effective: effective || undefined })}
          >
            {t('m.sub.applyChange')}
          </Button>
        </>
      }
    >
      <SelectField
        label={t('m.subs.plan')}
        value={planId}
        onChange={(e) => setPlanId(e.target.value)}
        hint={t('m.sub.sameCurrency', { asset: sub.asset })}
        options={(sameCurrency.some((p) => p.id === sub.plan.id) ? sameCurrency : [{ id: sub.plan.id, name: sub.plan.name, amount: sub.plan.amount, asset: sub.asset, interval: sub.plan.interval, intervalCount: sub.plan.intervalCount }, ...sameCurrency]).map((p) => ({
          value: p.id,
          label: `${p.name} — ${p.amount} ${p.asset} ${cadence(p.interval, p.intervalCount)}`,
        }))}
      />
      <Field label={t('m.subs.quantity')} inputMode="numeric" dir="ltr" value={quantity} onChange={(e) => setQuantity(e.target.value.trim())} error={qtyBad ? t('m.subs.quantityBad') : null} />
      <SelectField
        label={t('m.sub.when')}
        value={effective}
        onChange={(e) => setEffective(e.target.value as '' | 'now' | 'period_end')}
        hint={target ? t(`m.plans.prorationHint.${target.proration}` as MessageKey) : undefined}
        options={[
          { value: '', label: t('m.sub.when.rule') },
          { value: 'now', label: t('m.sub.when.now') },
          { value: 'period_end', label: t('m.sub.when.period_end') },
        ]}
      />
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}

function CancelDialog({ sub, busy, error, onClose, onSubmit }: { sub: SubscriptionDetail; busy: boolean; error: string | null; onClose: () => void; onSubmit: (body: { atPeriodEnd?: boolean; reason?: string }) => void }) {
  const t = useT();
  const paidPeriod = (sub.status === 'active' || sub.status === 'trialing') && Boolean(sub.currentPeriodEnd);
  const [atEnd, setAtEnd] = useState(paidPeriod);
  const [reason, setReason] = useState('');
  return (
    <Modal
      open
      title={t('m.sub.cancelTitle')}
      description={t('m.sub.cancelBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.sub.keep')}
          </Button>
          <Button variant="destructive" loading={busy} onClick={() => onSubmit({ atPeriodEnd: atEnd, reason: reason.trim() || undefined })}>
            {atEnd ? t('m.sub.cancelAtEnd') : t('m.sub.cancelNow')}
          </Button>
        </>
      }
    >
      {paidPeriod && <Switch checked={atEnd} onChange={setAtEnd} label={t('m.sub.atEndLabel')} description={t('m.sub.atEndHint')} />}
      <TextArea label={t('m.inv.voidReason')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} rows={2} hint={t('m.sub.reasonHint')} />
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
