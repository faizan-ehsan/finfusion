'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { FlaskConical, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Dispute } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState } from '@/components/pay/shared';
import { DISPUTE_REASONS, DueIn, ReasonLabel } from '@/components/merchant/disputes';
import { DataTable, DateText, Kpi, KpiGrid, LoadMore, Modal, Money, Notice, PortalPage, SelectField, StatusBadge, Tabs, TextArea, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #26 — disputes: what customers (or their card issuers) are disputing,
 * how much is frozen, and how long is left to answer. A dispute freezes the
 * amount at once; answering with evidence before the deadline sends it to
 * FinFusion's review; a loss returns the money to the customer and adds the
 * 15.00 dispute fee. The win rate is the last ninety days.
 */

const VIEWS = ['active', 'all', 'won', 'lost'] as const;
type View = (typeof VIEWS)[number];

export default function DisputesPage() {
  const t = useT();
  const router = useRouter();
  const { id, mode, can } = useM();
  const [view, setView] = useState<View>('active');
  const [testing, setTesting] = useState(false);
  const summary = useMQ(['disputes-summary'], (m, md) => merchantApi.disputeSummary(m, md));
  const list = usePaged<Dispute>(
    (cursor) =>
      merchantApi.disputes(id!, mode, {
        limit: 25,
        cursor,
        active: view === 'active' ? true : undefined,
        state: view === 'won' || view === 'lost' ? view : undefined,
      }),
    [id, mode, view],
  );

  const columns: Array<Column<Dispute>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (d) => <Money value={d.amount} asset={d.asset} strong /> },
    { key: 'reason', header: t('m.disp.reason'), cell: (d) => <ReasonLabel code={d.reasonCode} /> },
    { key: 'state', header: t('m.common.status'), cell: (d) => <StatusBadge status={d.state} /> },
    { key: 'due', header: t('m.disp.respondBy'), cell: (d) => (d.active && (d.state === 'open' || d.state === 'evidence') ? <DueIn iso={d.evidenceDueAt} /> : <span className="text-muted">—</span>) },
    { key: 'source', header: t('m.disp.source'), cell: (d) => t(`m.disp.source.${d.source}` as MessageKey), hideBelow: 'md' },
    { key: 'opened', header: t('m.disp.opened'), cell: (d) => <DateText iso={d.createdAt} />, align: 'end', hideBelow: 'sm' },
  ];

  return (
    <PortalPage
      title={t('m.disp.title')}
      description={t('m.disp.subtitle')}
      perm="disputes:read"
      actions={
        mode === 'test' &&
        can('developers:manage') && (
          <Button size="sm" variant="outline" onClick={() => setTesting(true)}>
            <FlaskConical className="h-4 w-4" aria-hidden />
            {t('m.disp.openTest')}
          </Button>
        )
      }
    >
      {(summary.data?.data ?? []).map((s) => (
        <section key={s.asset} aria-label={t('m.disp.summaryIn', { asset: s.asset })}>
          <KpiGrid>
            <Kpi label={t('m.disp.needAnswer')} icon={ShieldAlert} tone={s.active > 0 ? 'warning' : 'default'} value={<span className="tabular-nums">{s.active}</span>} hint={t('m.disp.dueSoon', { count: s.dueSoon })} />
            <Kpi label={t('m.disp.frozen')} value={<Money value={s.atRisk} asset={s.asset} strong />} hint={t('m.disp.frozenHint')} />
            <Kpi
              label={t('m.disp.winRate')}
              icon={ShieldCheck}
              tone="success"
              value={s.last90Days.winRate === null ? '—' : <span className="tabular-nums">{Math.round(s.last90Days.winRate * 100)}%</span>}
              hint={t('m.disp.wonLost', { won: s.last90Days.won, lost: s.last90Days.lost })}
            />
            <Kpi label={t('m.disp.lost90')} tone={/[1-9]/.test(s.last90Days.lostAmount) ? 'danger' : 'default'} value={<Money value={s.last90Days.lostAmount} asset={s.asset} strong />} hint={t('m.disp.fees90', { amount: s.last90Days.disputeFees, asset: s.asset })} />
          </KpiGrid>
        </section>
      ))}
      {summary.data && (
        <p className="text-xs text-muted">
          {t('m.disp.rules', { days: summary.data.evidenceDays })}
          {summary.data.daySeconds < 86_400 ? ` ${t('m.disp.sandboxDay', { seconds: summary.data.daySeconds })}` : ''}
        </p>
      )}
      <Tabs label={t('m.disp.filter')} value={view} onChange={setView} tabs={VIEWS.map((v) => ({ id: v, label: t(`m.disp.view.${v}` as MessageKey) }))} />
      <DataTable
        caption={t('m.disp.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(d) => d.id}
        href={(d) => `/m/disputes/${d.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={ShieldCheck} title={view === 'active' ? t('m.disp.noneActive') : t('m.disp.none')} body={t('m.disp.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      {testing && <TestDispute onClose={() => setTesting(false)} onOpened={(did) => router.push(`/m/disputes/${did}`)} />}
    </PortalPage>
  );
}

function TestDispute({ onClose, onOpened }: { onClose: () => void; onOpened: (id: string) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const payments = useMQ(['payments', 'disputable'], (m) => merchantApi.payments(m, 'test', { limit: 50, status: 'succeeded' }));
  const [paymentId, setPaymentId] = useState('');
  const [reasonCode, setReasonCode] = useState<(typeof DISPUTE_REASONS)[number]>('not_received');
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const choices = (payments.data?.data ?? []).filter((p) => /[1-9]/.test(p.amount) && p.disputed !== p.amount);
  const invalid = !paymentId || reason.trim().length < 5 || (amount !== '' && !/^\d{1,12}(\.\d{1,3})?$/.test(amount));

  async function open() {
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      const d = await merchantApi.testDispute(id!, { paymentId, reasonCode, reason: reason.trim(), amount: amount || undefined });
      await client.invalidateQueries({ queryKey: ['m', id] });
      onOpened(d.id);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('m.disp.openTest')}
      description={t('m.disp.openTestBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button onClick={() => void open()} loading={busy} disabled={invalid}>
            {t('m.disp.openTestGo')}
          </Button>
        </>
      }
    >
      {payments.data && choices.length === 0 ? (
        <Notice tone="warning">{t('m.disp.noTestPayments')}</Notice>
      ) : (
        <SelectField
          label={t('m.refunds.payment')}
          value={paymentId}
          onChange={(e) => setPaymentId(e.target.value)}
          options={[
            { value: '', label: t('m.disp.pickPayment') },
            ...choices.map((p) => ({ value: p.id, label: `${p.amount} ${p.asset} — ${p.orderReference ?? p.description ?? p.id.slice(0, 8)}` })),
          ]}
        />
      )}
      <SelectField
        label={t('m.disp.reason')}
        value={reasonCode}
        onChange={(e) => setReasonCode(e.target.value as (typeof DISPUTE_REASONS)[number])}
        options={DISPUTE_REASONS.map((r) => ({ value: r, label: t(`m.disp.reason.${r}` as MessageKey) }))}
      />
      <TextArea label={t('m.disp.customerSays')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} rows={3} hint={t('m.disp.customerSaysHint')} />
      <Field label={t('m.disp.amountOptional')} inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value.trim())} hint={t('m.disp.amountOptionalHint')} />
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
