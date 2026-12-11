'use client';

import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import type { Bill } from '@/lib/payments-ii';

/**
 * BillDetailCard — the fetched bill, before you agree to pay it (screen 36).
 *
 * ## The surcharge is not a footnote
 *
 * A biller's late-payment surcharge is the single most common cause of "the app
 * charged me more than the bill said". It gets its own line in the breakdown,
 * in warning colour, with the word "surcharge" — never folded into the total and
 * never rendered only as the difference between two numbers the user is
 * expected to subtract.
 *
 * ## Amount, then fee, then total, and the total is the biggest thing here
 *
 * The number the user is authorising is `total`. Everything above it explains
 * how it was reached. This ordering is not aesthetic: a confirmation screen
 * whose most prominent number is not the amount leaving the account is how
 * people end up surprised.
 */
export interface BillDetailCardProps {
  bill: Bill;
  className?: string;
  /** Rendered under the breakdown — the pay button, usually. */
  footer?: React.ReactNode;
}

const fmt = (v: string) =>
  Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** Tone only — the words come from the dictionary, inside the component. */
const STATUS_TONE: Record<Bill['status'], string> = {
  fetched: 'bg-info/10 text-info',
  paid: 'bg-success/10 text-success',
  expired: 'bg-surface-2 text-muted',
  failed: 'bg-danger/10 text-danger',
};

const STATUS_KEY = {
  fetched: 'bills.statusDue',
  paid: 'bills.statusPaid',
  expired: 'bills.statusExpired',
  failed: 'bills.statusFailed',
} as const;

export function BillDetailCard({ bill, className, footer }: BillDetailCardProps) {
  const t = useT();
  const statusTone = STATUS_TONE[bill.status];
  const statusLabel = t(STATUS_KEY[bill.status]);
  const surcharge = Number(bill.surcharge);
  const fee = Number(bill.fee);

  const due = new Date(bill.dueDate);
  const overdue = bill.status === 'fetched' && due.getTime() < Date.now();

  return (
    <div
      className={cn(
        'overflow-hidden rounded-xl border border-border bg-surface shadow-e1 animate-scale-in',
        className,
      )}
    >
      <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-text">{bill.billerName}</h2>
          <p className="mt-0.5 truncate text-sm text-muted">
            {bill.customerName} · <span className="font-mono">{bill.reference}</span>
          </p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium',
            statusTone,
          )}
        >
          {statusLabel}
        </span>
      </header>

      <dl className="divide-y divide-border px-5">
        <Row label={t('bills.period')} value={bill.period} />
        <Row
          label={t('bills.dueDate')}
          value={
            <span className={cn(overdue && 'font-semibold text-danger')}>
              {day(bill.dueDate)}
              {overdue && <span className="ms-1 font-normal">· {t('bills.overdue')}</span>}
            </span>
          }
        />
        <Row
          label={t('bills.amount')}
          value={
            <span className="tabular-nums">
              {fmt(bill.amount)} {bill.asset}
            </span>
          }
        />

        {surcharge > 0 && (
          <Row
            label={<span className="text-warning">{t('bills.lateSurcharge')}</span>}
            value={
              <span className="tabular-nums font-medium text-warning">
                +{fmt(bill.surcharge)} {bill.asset}
              </span>
            }
            hint={t('bills.lateSurchargeHint')}
          />
        )}

        <Row
          label={t('bills.platformFee')}
          value={
            <span className="tabular-nums">
              {fee > 0 ? `+${fmt(bill.fee)} ${bill.asset}` : t('bills.free')}
            </span>
          }
        />
      </dl>

      <div className="flex items-baseline justify-between gap-3 border-t border-border bg-surface-2 px-5 py-4">
        <span className="text-sm font-medium text-muted">{t('bills.youPay')}</span>
        <span className="text-2xl font-bold tabular-nums text-text">
          {fmt(bill.total)} <span className="text-base font-medium text-muted">{bill.asset}</span>
        </span>
      </div>

      {bill.paidAt !== null && (
        <p className="border-t border-border px-5 py-3 text-xs text-muted">
          {t('bills.paidOn', { date: day(bill.paidAt) })}
          {bill.entryId !== null && (
            <>
              {' · '}
              <span className="font-mono">{bill.entryId}</span>
            </>
          )}
        </p>
      )}

      {footer && <div className="border-t border-border px-5 py-4">{footer}</div>}
    </div>
  );
}

function Row({
  label,
  value,
  hint,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-3">
      <dt className="text-sm text-muted">
        {label}
        {hint && <span className="mt-0.5 block text-xs text-muted/80">{hint}</span>}
      </dt>
      <dd className="shrink-0 text-sm font-medium text-text">{value}</dd>
    </div>
  );
}
