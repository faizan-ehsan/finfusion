'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CheckCircle2, Clock, Gavel, MessageSquareReply, ShieldAlert, Undo2, XCircle } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import {
  checkout,
  checkoutErrorText,
  DISPUTE_REASONS,
  type CustomerPayment,
  type DisputeReason,
  type DisputeState,
  type SubscriptionStatus,
} from '@/lib/checkout';
import { amountMinor } from '@/lib/invoice-math';
import { useFmt } from '@/lib/use-fmt';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Modal, Money, Notice, TextArea } from '@/components/merchant/ui';

/**
 * Pieces the customer's merchant-suite screens share (P6.11): the dispute and
 * subscription status pills, a reason's words, and the dialog that opens a
 * dispute — used from the transaction detail screen (#15) and the disputes
 * list, so a dispute opens the same way from either.
 */

// --- Disputes -------------------------------------------------------------------------------

/**
 * A dispute's state in the customer's words. The service names outcomes from
 * the business's side — `lost` means the business lost, so the customer was
 * repaid — and showing "Lost" to the person who won would be exactly backwards.
 */
const DISPUTE_STATE: Record<DisputeState, { key: MessageKey; tone: string; icon: typeof Clock }> = {
  open: { key: 'c.disp.state.open', tone: 'border-warning/30 bg-warning/10 text-warning', icon: Clock },
  evidence: { key: 'c.disp.state.evidence', tone: 'border-info/30 bg-info/10 text-info', icon: MessageSquareReply },
  review: { key: 'c.disp.state.review', tone: 'border-primary/30 bg-primary/10 text-primary', icon: Gavel },
  lost: { key: 'c.disp.state.lost', tone: 'border-success/30 bg-success/10 text-success', icon: CheckCircle2 },
  won: { key: 'c.disp.state.won', tone: 'border-border bg-surface-2 text-muted', icon: XCircle },
  withdrawn: { key: 'c.disp.state.withdrawn', tone: 'border-border bg-surface-2 text-muted', icon: Undo2 },
};

export function disputeStateKey(state: DisputeState): MessageKey {
  return DISPUTE_STATE[state].key;
}

export function DisputeStatePill({ state, className }: { state: DisputeState; className?: string }) {
  const t = useT();
  const s = DISPUTE_STATE[state];
  const Icon = s.icon;
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold', s.tone, className)}>
      <Icon className="h-3.5 w-3.5" aria-hidden />
      {t(s.key)}
    </span>
  );
}

/** A reason the customer gave, in their language; a card network's code (a chargeback) as it came. */
export function DisputeReasonText({ code }: { code: string }) {
  const t = useT();
  return (DISPUTE_REASONS as readonly string[]).includes(code) ? <>{t(`c.disp.reason.${code}` as MessageKey)}</> : <bdi dir="ltr">{code}</bdi>;
}

const REASON_MIN = 5;
const REASON_MAX = 1000;

/**
 * Opening a dispute on one payment. The amount defaults to all that can still
 * be disputed — the common case — and is checked here, at the currency's own
 * precision, against that ceiling; the service checks it again.
 *
 * On success the person is taken to the new dispute's thread, because the next
 * thing that happens (the business's reply) happens there.
 */
export function OpenDisputeDialog({ payment, open, onClose }: { payment: CustomerPayment | null; open: boolean; onClose: () => void }) {
  const t = useT();
  const f = useFmt();
  const router = useRouter();
  const [reasonCode, setReasonCode] = useState<DisputeReason>('not_received');
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !payment) return;
    setReasonCode('not_received');
    setReason('');
    setAmount(payment.disputable);
    setTouched(false);
    setError(null);
  }, [open, payment]);

  if (!payment) return null;

  // The precision the server used for this payment's amounts is the currency's.
  const scale = payment.disputable.split('.')[1]?.length ?? 0;
  const max = amountMinor(payment.disputable, scale);
  const asked = amount.trim() === '' ? null : amountMinor(amount, scale);
  const amountProblem =
    amount.trim() === '' || asked === null
      ? t('c.disp.open.amountBad', { example: payment.disputable })
      : max !== null && asked > max
        ? t('c.disp.open.amountTooMuch', { max: payment.disputable, asset: payment.asset })
        : null;
  const reasonProblem = reason.trim().length < REASON_MIN ? t('c.disp.open.detailsShort') : null;
  const whole = asked !== null && max !== null && asked === max;

  async function submit() {
    setTouched(true);
    if (!payment || amountProblem || reasonProblem) return;
    setBusy(true);
    setError(null);
    try {
      const d = await checkout.openDispute(payment.id, {
        reasonCode,
        reason: reason.trim(),
        // All of it is the service's default; sending it only when it differs keeps the request honest about intent.
        ...(whole ? {} : { amount: amount.trim() }),
      });
      router.push(`/disputes/${d.id}`);
    } catch (e) {
      setError(checkoutErrorText(t, e));
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy}
      wide
      title={t('c.disp.open.title')}
      description={t('c.disp.open.body', { name: payment.merchant.name })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('action.cancel')}
          </Button>
          <Button variant="destructive" loading={busy} onClick={() => void submit()} data-testid="dispute-submit">
            <ShieldAlert className="h-4 w-4" aria-hidden />
            {t('c.disp.open.submit')}
          </Button>
        </>
      }
    >
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/60 px-4 py-3 text-sm">
        <div className="min-w-0">
          <p className="truncate font-semibold">{payment.merchant.name}</p>
          <p className="text-xs text-muted">
            {payment.paidAt ? f.dateTime(payment.paidAt) : '—'}
            {payment.description ? (
              <>
                {' · '}
                <bdi>{payment.description}</bdi>
              </>
            ) : null}
          </p>
        </div>
        <Money value={payment.amount} asset={payment.asset} strong />
      </div>

      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium">{t('c.disp.open.reasonLegend')}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {DISPUTE_REASONS.map((code) => (
            <label
              key={code}
              className={cn(
                'flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-sm transition-colors focus-within:ring-2 focus-within:ring-primary/40',
                reasonCode === code ? 'border-primary bg-primary/5' : 'border-border hover:bg-surface-2',
              )}
            >
              <input
                type="radio"
                name="dispute-reason"
                value={code}
                checked={reasonCode === code}
                onChange={() => setReasonCode(code)}
                className="mt-1 accent-[var(--color-primary)]"
              />
              <span>
                <span className="block font-medium">{t(`c.disp.reason.${code}` as MessageKey)}</span>
                <span className="block text-xs text-muted">{t(`c.disp.reasonHint.${code}` as MessageKey)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <TextArea
        label={t('c.disp.open.details')}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        maxLength={REASON_MAX}
        rows={4}
        hint={t('c.disp.open.detailsHint', { count: reason.trim().length, max: REASON_MAX })}
        error={touched ? reasonProblem : null}
        data-testid="dispute-reason"
      />

      <Field
        label={t('c.disp.open.amount', { asset: payment.asset })}
        inputMode="decimal"
        dir="ltr"
        value={amount}
        onChange={(e) => setAmount(e.target.value.trim())}
        hint={t('c.disp.open.amountHint', { max: payment.disputable, asset: payment.asset })}
        error={touched || amount !== payment.disputable ? amountProblem : null}
      />

      {payment.disputeWindowEndsAt && <p className="text-xs text-muted">{t('c.disp.open.windowEnds', { date: f.date(payment.disputeWindowEndsAt) })}</p>}
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}

// --- Subscriptions ------------------------------------------------------------------------

const SUB_STATUS: Record<SubscriptionStatus, { key: MessageKey; tone: string }> = {
  incomplete: { key: 'subscribe.statusIncomplete', tone: 'bg-surface-2 text-muted' },
  incomplete_expired: { key: 'subscribe.statusExpired', tone: 'bg-surface-2 text-muted' },
  trialing: { key: 'subscribe.statusTrialing', tone: 'bg-primary/10 text-primary' },
  active: { key: 'subscribe.statusActive', tone: 'bg-success/12 text-success' },
  past_due: { key: 'subscribe.statusPastDue', tone: 'bg-danger/10 text-danger' },
  canceled: { key: 'subscribe.statusCanceled', tone: 'bg-surface-2 text-muted' },
};

export function SubscriptionStatusPill({ status }: { status: SubscriptionStatus }) {
  const t = useT();
  const s = SUB_STATUS[status];
  return <span className={cn('shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold', s.tone)}>{t(s.key)}</span>;
}
