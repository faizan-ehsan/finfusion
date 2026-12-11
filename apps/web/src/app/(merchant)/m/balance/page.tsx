'use client';

import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, CheckCircle2, Clock, Landmark, Scale, ShieldAlert } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { isStepUp, useM, useMQ } from '@/lib/use-merchant';
import { idemKey, merchantApi, type BalanceCurrency, type Withdrawal } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { RowSkeleton } from '@/components/pay/shared';
import { StepUpDialog } from '@/components/step-up-dialog';
import { ApiErrorNotice, DataTable, DateText, LinkButton, LoadMore, Modal, Money, Notice, Panel, PortalPage, SelectField, StatusBadge, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #25 — the balance: what is available now, what is still settling and
 * when, the reserve and when it comes back, what a dispute has frozen, and
 * anything the business owes. Live money can be withdrawn — by the owner only,
 * to the owner's own FinFusion wallet, confirmed with step-up, and sent with an
 * idempotency key so a double click or a retry after step-up is one withdrawal.
 *
 * Live balances come from the ledger and are reconciled against the payments
 * behind them; the screen says so when they agree, and says plainly when not.
 */
export default function BalancePage() {
  const t = useT();
  const { mode, merchant, can } = useM();
  const q = useMQ(['balance'], (m, md) => merchantApi.balance(m, md));
  const [withdrawing, setWithdrawing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const canWithdraw = can('balance:withdraw') && mode === 'live';
  const anyWithdrawable = (q.data?.balances ?? []).some((b) => /[1-9]/.test(b.withdrawable));

  return (
    <PortalPage
      title={t('m.bal.title')}
      description={t('m.bal.subtitle')}
      perm="finance:read"
      actions={
        <>
          <LinkButton href="/m/settlements" variant="outline">
            {t('m.nav.settlementRuns')}
          </LinkButton>
          {canWithdraw && (
            <Button size="sm" onClick={() => setWithdrawing(true)} disabled={!anyWithdrawable}>
              <ArrowDownToLine className="h-4 w-4" aria-hidden />
              {t('m.bal.withdraw')}
            </Button>
          )}
        </>
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {mode === 'test' && <Notice>{merchant?.liveEnabled ? t('m.bal.testNote') : t('m.bal.testNoteNotLive')}</Notice>}
      {mode === 'live' && !can('balance:withdraw') && <Notice>{t('m.bal.ownerOnly')}</Notice>}
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <RowSkeleton rows={5} />
      ) : q.data.balances.length === 0 ? (
        <Panel>
          <p className="text-sm text-muted">{t('m.bal.empty')}</p>
        </Panel>
      ) : (
        q.data.balances.map((b) => <CurrencyBalance key={b.asset} b={b} />)
      )}
      {q.data && (
        <p className="text-xs text-muted">
          {q.data.nextRunAt && (
            <>
              {t('m.balance.nextRun')}: <DateText iso={q.data.nextRunAt} time />.{' '}
            </>
          )}
          {t('m.bal.terms')}
        </p>
      )}
      {mode === 'live' && <Withdrawals />}
      {withdrawing && q.data && (
        <WithdrawDialog
          balances={q.data.balances}
          onClose={() => setWithdrawing(false)}
          onDone={(w) => {
            setWithdrawing(false);
            setNotice(t('m.bal.withdrawn', { amount: w.amount, asset: w.asset }));
          }}
        />
      )}
    </PortalPage>
  );
}

function CurrencyBalance({ b }: { b: BalanceCurrency }) {
  const t = useT();
  const owes = /[1-9]/.test(b.owed.total);
  const tiles: Array<{ key: MessageKey; value: string; hint: MessageKey; icon: typeof Clock; tone?: string }> = [
    { key: 'm.bal.available', value: b.available, hint: 'm.bal.availableHint', icon: CheckCircle2, tone: 'text-success' },
    { key: 'm.bal.pending', value: b.pending, hint: 'm.bal.pendingHint', icon: Clock },
    { key: 'm.bal.reserve', value: b.reserve, hint: 'm.bal.reserveHint', icon: Scale },
    { key: 'm.bal.disputed', value: b.disputed, hint: 'm.bal.disputedHint', icon: ShieldAlert, tone: /[1-9]/.test(b.disputed) ? 'text-warning' : undefined },
  ];
  return (
    <section className="space-y-4" aria-label={t('m.bal.in', { asset: b.asset })}>
      <div className="rounded-2xl border border-border bg-gradient-to-br from-primary/10 via-surface to-surface p-6 shadow-e1">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted">{t('m.bal.withdrawable', { asset: b.asset })}</p>
            <p className="mt-1 font-display text-4xl font-bold">
              <Money value={b.withdrawable} asset={b.asset} strong />
            </p>
            {/[1-9]/.test(b.withdrawing) && (
              <p className="mt-1 text-sm text-muted">
                {t('m.bal.withdrawing')} <Money value={b.withdrawing} asset={b.asset} />
              </p>
            )}
          </div>
          <Reconciliation b={b} />
        </div>
        <dl className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {tiles.map((tile) => (
            <div key={tile.key} className="rounded-xl border border-border bg-surface/80 p-3">
              <dt className="flex items-center gap-1.5 text-xs font-medium text-muted">
                <tile.icon className={`h-3.5 w-3.5 ${tile.tone ?? ''}`} aria-hidden />
                {t(tile.key)}
              </dt>
              <dd className="mt-1 text-lg">
                <Money value={tile.value} asset={b.asset} strong />
              </dd>
              <dd className="mt-0.5 text-xs text-muted">{t(tile.hint)}</dd>
            </div>
          ))}
        </dl>
      </div>
      {owes && (
        <Notice tone="warning" title={t('m.bal.owesTitle', { amount: b.owed.total, asset: b.asset })}>
          {t('m.bal.owesBody')}
          <ul className="mt-2 space-y-1">
            {b.owed.debts
              .filter((d) => /[1-9]/.test(d.outstanding))
              .map((d) => (
                <li key={d.id} className="flex flex-wrap justify-between gap-2">
                  <span>{t(`m.bal.debt.${['dispute_loss', 'dispute_fee'].includes(d.kind) ? d.kind : 'other'}` as MessageKey)}</span>
                  <Money value={d.outstanding} asset={d.asset} />
                </li>
              ))}
          </ul>
        </Notice>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <Schedule title={t('m.bal.settling')} empty={t('m.bal.settlingNone')} rows={b.settling} asset={b.asset} />
        <Schedule title={t('m.bal.releasing')} empty={t('m.bal.releasingNone')} rows={b.releasing} asset={b.asset} />
      </div>
    </section>
  );
}

function Reconciliation({ b }: { b: BalanceCurrency }) {
  const t = useT();
  if (!b.reconciliation) {
    return <span className="rounded-full bg-surface-2 px-3 py-1 text-xs text-muted">{b.source === 'sandbox' ? t('m.bal.sandboxSource') : t('m.bal.ledgerSource')}</span>;
  }
  const r = b.reconciliation;
  return (
    <div className="text-end">
      <StatusBadge status={r.status} />
      <p className="mt-1 max-w-[16rem] text-xs text-muted">
        {r.status === 'ok' ? t('m.bal.reconOk') : r.status === 'in_flight' ? t('m.bal.reconInFlight', { count: r.inFlight }) : t('m.bal.reconMismatch')}
      </p>
    </div>
  );
}

function Schedule({ title, empty, rows, asset }: { title: string; empty: string; rows: Array<{ on: string; payments: number; amount: string }>; asset: string }) {
  const t = useT();
  return (
    <Panel title={title}>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{empty}</p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((r) => (
            <li key={r.on} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span>
                <DateText iso={r.on} time />
                <span className="block text-xs text-muted">{t('m.settle.paymentsCount', { count: r.payments })}</span>
              </span>
              <Money value={r.amount} asset={asset} strong />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function Withdrawals() {
  const t = useT();
  const { id } = useM();
  const list = usePaged<Withdrawal>((cursor) => merchantApi.withdrawals(id!, { limit: 20, cursor }), [id]);
  const columns: Array<Column<Withdrawal>> = [
    { key: 'a', header: t('m.common.amount'), cell: (w) => <Money value={w.amount} asset={w.asset} strong /> },
    { key: 's', header: t('m.common.status'), cell: (w) => <StatusBadge status={w.status} /> },
    { key: 'to', header: t('m.bal.to'), cell: () => t('m.bal.ownerWallet'), hideBelow: 'sm' },
    { key: 'f', header: t('m.sub.reason'), cell: (w) => (w.failure?.message ? <bdi className="text-xs">{w.failure.message}</bdi> : '—'), hideBelow: 'md' },
    { key: 'd', header: t('m.common.date'), cell: (w) => <DateText iso={w.createdAt} time />, align: 'end' },
  ];
  return (
    <Panel title={t('m.bal.history')}>
      <DataTable
        caption={t('m.bal.history')}
        columns={columns}
        rows={list.rows}
        rowKey={(w) => w.id}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<p className="text-sm text-muted">{t('m.bal.noWithdrawals')}</p>}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
    </Panel>
  );
}

const AMOUNT = /^\d{1,12}(\.\d{1,3})?$/;

function WithdrawDialog({ balances, onClose, onDone }: { balances: BalanceCurrency[]; onClose: () => void; onDone: (w: Withdrawal) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const choices = balances.filter((b) => /[1-9]/.test(b.withdrawable));
  const [asset, setAsset] = useState(choices[0]?.asset ?? '');
  const chosen = choices.find((b) => b.asset === asset);
  const [amount, setAmount] = useState(chosen?.withdrawable ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  // One key per withdrawal the person means: kept across the step-up retry, renewed if they change it.
  const key = useMemo(() => idemKey('wd'), [asset, amount]); // eslint-disable-line react-hooks/exhaustive-deps

  const bad = amount !== '' && !AMOUNT.test(amount);
  const tooMuch = !bad && amount !== '' && chosen !== undefined && Number(amount) > Number(chosen.withdrawable);
  const zero = amount !== '' && !bad && !/[1-9]/.test(amount);
  const invalid = !chosen || amount === '' || bad || tooMuch || zero;

  async function submit() {
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      const w = await merchantApi.withdraw(id!, { asset, amount }, key);
      await client.invalidateQueries({ queryKey: ['m', id] });
      onDone(w);
    } catch (e) {
      if (isStepUp(e)) setStepUp(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('m.bal.withdraw')}
      description={t('m.bal.withdrawBody')}
      onClose={onClose}
      busy={busy}
      footer={
        !stepUp && (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void submit()} loading={busy} disabled={invalid}>
              <Landmark className="h-4 w-4" aria-hidden />
              {chosen && amount && !invalid ? t('m.bal.withdrawAmount', { amount, asset }) : t('m.bal.withdraw')}
            </Button>
          </>
        )
      }
    >
      {stepUp ? (
        <StepUpDialog
          reason={t('m.bal.stepUp', { amount, asset })}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void submit();
          }}
        />
      ) : (
        <>
          {choices.length > 1 && (
            <SelectField
              label={t('m.common.currency')}
              value={asset}
              onChange={(e) => {
                setAsset(e.target.value);
                setAmount(choices.find((b) => b.asset === e.target.value)?.withdrawable ?? '');
              }}
              options={choices.map((b) => ({ value: b.asset, label: `${b.asset} — ${b.withdrawable}` }))}
            />
          )}
          <Field
            label={t('m.refund.amount', { asset })}
            inputMode="decimal"
            dir="ltr"
            value={amount}
            onChange={(e) => setAmount(e.target.value.trim())}
            error={bad ? t('m.refund.malformed') : tooMuch ? t('m.bal.tooMuch', { max: chosen?.withdrawable ?? '', asset }) : zero ? t('m.refund.zero') : null}
            hint={chosen ? t('m.bal.canWithdraw', { amount: chosen.withdrawable, asset }) : undefined}
          />
          <Notice tone="warning">{t('m.bal.withdrawWarn')}</Notice>
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}
