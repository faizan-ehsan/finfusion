'use client';

import { Info } from 'lucide-react';
import { useT } from '@/lib/i18n';
import type { Eligibility, LoanView } from '@/lib/growth-api';
import { DataTable, DateText, GStatus, Money, type Column } from '@/components/growth/ui';

/*
 * The nano-loan's named components (P07 UI Requirements, web #61–62):
 * LoanOffer and RepaymentSchedule. Lifted from the pages in the Phase 7 audit.
 */

const toMinor = (v: string) => Math.round(Number(v) * 100);
const rupees = (minor: number) => (minor / 100).toFixed(2);

/** The offer for an amount, as the server will compute it: a flat charge, two halves (the second takes the paisa). */
export function previewLoan(amount: string, offer: Eligibility['offer']) {
  const principal = toMinor(amount);
  const charge = Math.round((principal * offer.chargePercent) / 100);
  const total = principal + charge;
  const first = Math.floor(total / 2);
  return { charge: rupees(charge), total: rupees(total), first: rupees(first), second: rupees(total - first) };
}

/** Web #61 "LoanOffer": what an amount costs — the money you get, the charge, the total and the two installments. */
export function LoanOffer({ amount, offer }: { amount: string; offer: Eligibility['offer'] }) {
  const t = useT();
  const p = previewLoan(amount, offer);
  const half = Math.round(offer.termDays / 2);
  return (
    <div className="space-y-2">
      <div className="rounded-xl border border-border bg-surface-2/50 p-4 text-sm" aria-label={t('g.loan.offer')}>
        <dl className="grid grid-cols-2 gap-2">
          <dt className="text-muted">{t('g.loan.youGet')}</dt>
          <dd className="text-end font-semibold">
            <Money value={amount} asset="PKR" />
          </dd>
          <dt className="text-muted">{t('g.loan.charge', { percent: offer.chargePercent })}</dt>
          <dd className="text-end">
            <Money value={p.charge} asset="PKR" />
          </dd>
          <dt className="text-muted">{t('g.loan.repayTotal')}</dt>
          <dd className="text-end font-semibold">
            <Money value={p.total} asset="PKR" />
          </dd>
          <dt className="text-muted">{t('g.loan.inst', { seq: 1, days: half })}</dt>
          <dd className="text-end">
            <Money value={p.first} asset="PKR" />
          </dd>
          <dt className="text-muted">{t('g.loan.inst', { seq: 2, days: offer.termDays })}</dt>
          <dd className="text-end">
            <Money value={p.second} asset="PKR" />
          </dd>
        </dl>
      </div>
      {offer.accelerated && (
        <p className="flex items-start gap-1.5 text-xs text-muted">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /> {t('g.loan.sandboxClock', { seconds: offer.dayLengthSeconds })}
        </p>
      )}
    </div>
  );
}

type Inst = LoanView['installments'][number];

/** Web #62 "RepaymentSchedule": the two installments — due, amount, late fee, status, when paid. */
export function RepaymentSchedule({ installments }: { installments: LoanView['installments'] }) {
  const t = useT();
  const columns: Array<Column<Inst>> = [
    { key: 'seq', header: t('g.loan.col.seq'), cell: (i) => `#${i.seq}` },
    { key: 'due', header: t('g.loan.col.due'), cell: (i) => <DateText iso={i.dueAt} time /> },
    { key: 'amount', header: t('g.tx.col.amount'), align: 'end', cell: (i) => <Money value={i.amount} asset="PKR" strong /> },
    {
      key: 'late',
      header: t('g.loan.col.lateFee'),
      align: 'end',
      hideBelow: 'sm',
      cell: (i) => (Number(i.lateFee) > 0 ? <Money value={i.lateFee} asset="PKR" className="text-danger" /> : '—'),
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (i) => <GStatus status={i.status} /> },
    { key: 'paid', header: t('g.loan.col.paid'), hideBelow: 'md', cell: (i) => (i.paidAt ? <DateText iso={i.paidAt} time /> : '—') },
  ];
  return <DataTable caption={t('g.loan.schedule')} columns={columns} rows={installments} rowKey={(i) => String(i.seq)} />;
}
