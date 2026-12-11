'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, FileText, Repeat2, ShieldAlert, ShoppingBag, Undo2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Amount, ErrorState, RowSkeleton, StatusPill, Timeline, type TimelineStep } from '@/components/pay/shared';
import { DisputeStatePill, OpenDisputeDialog } from '@/components/customer/parts';
import { payments, type ActivityItem, type Transfer } from '@/lib/payments';
import { checkout, checkoutErrorText, type CustomerPayment } from '@/lib/checkout';
import { invalidateAfterPayment } from '@/lib/use-payments';
import { ApiError, fetchDocument } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

type ReceiptState = 'idle' | 'pending' | 'ready' | 'failed' | 'slow';

/**
 * `/activity/[id]` — one movement in full (web screen 15).
 *
 * ## The receipt is polled, not awaited
 *
 * Generation is asynchronous by design, so the endpoint answers `202` while the
 * PDF is being made. Polling with a ceiling is the honest handling: the button
 * says what is happening rather than either spinning forever or claiming the
 * receipt does not exist. A permanent failure (`409`) stops the polling — a
 * client that kept asking for a document that is never coming would be worse
 * than one that gives up and says so.
 *
 * ## A purchase from a business can be disputed from here (P6.11)
 *
 * Screen 15 lists "dispute/refund" among its actions. A `merchant_payment`
 * shares its id with the business's payment, so the screen asks the merchant
 * service about that one payment — whether a dispute is open, how much can
 * still be disputed and until when — and offers the action only when the
 * answer allows it. Every line of the screen is translated (it was English
 * through P6.10).
 */
export default function ActivityDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const t = useT();
  const f = useFmt();

  const [item, setItem] = useState<ActivityItem | null>(null);
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [purchase, setPurchase] = useState<CustomerPayment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ReceiptState>('idle');
  const [refunding, setRefunding] = useState(false);
  const [refundNote, setRefundNote] = useState<string | null>(null);
  const [refundError, setRefundError] = useState<string | null>(null);
  const [disputing, setDisputing] = useState(false);
  const qc = useQueryClient();

  const refund = async () => {
    setRefunding(true);
    setRefundError(null);
    try {
      const sent = await payments.refund(id);
      setRefundNote(t('c.tx.refunded', { amount: sent.amount, asset: sent.asset }));
      // A refund is a payment, so it lands in the feed and changes the balance.
      invalidateAfterPayment(qc);
    } catch (e) {
      setRefundError(e instanceof ApiError ? checkoutErrorText(t, e) : t('c.tx.refundFailed'));
    } finally {
      setRefunding(false);
    }
  };

  useEffect(() => {
    payments
      .activityOne(id)
      .then(async (a) => {
        setItem(a);
        // A bank transfer has a lifecycle worth showing; a P2P send does not.
        if (a.kind === 'transfer') {
          setTransfer(await payments.transfer(a.id).catch(() => null));
        }
        // A purchase from a business: what can still be disputed. A 404 (a payment
        // still pending, or one that failed) simply means there is nothing to offer.
        if (a.kind === 'merchant_payment' && a.direction === 'out') {
          setPurchase(await checkout.myPayment(a.id).catch(() => null));
        }
      })
      .catch(() => setError(t('c.tx.notFound')));
  }, [id, t]);

  const fetchReceipt = useCallback(async () => {
    setReceipt('pending');
    for (let attempt = 0; attempt < 12; attempt++) {
      // `fetchDocument`, not a bare `fetch`: a bare fetch sends no Authorization
      // header, so every attempt was a 401 and the button looked like it did nothing.
      const res = await fetchDocument(payments.receiptPath(id));
      if (res.status === 200) {
        setReceipt('ready');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        // A real download rather than `window.open`: after several awaits the
        // browser no longer treats an open as user-initiated, and blocks it.
        const a = document.createElement('a');
        a.href = url;
        a.download = `finfusion-receipt-${id.slice(0, 8)}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
      }
      if (res.status === 409) {
        setReceipt('failed');
        return;
      }
      await new Promise((r) => setTimeout(r, 900));
    }
    // Still queued after ~11s: not an error, just slower than a person will wait — said so.
    setReceipt('slow');
  }, [id]);

  if (error) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('c.tx.title')} back="/activity" />
        <ErrorState message={error} />
      </div>
    );
  }

  if (!item) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('c.tx.title')} back="/activity" />
        <RowSkeleton rows={5} />
      </div>
    );
  }

  const steps: TimelineStep[] = transfer
    ? buildTransferTimeline(transfer)
    : [
        { status: 'created', at: item.occurredAt, done: true },
        {
          status: item.status,
          at: item.occurredAt,
          done: /settled|succeeded|completed/i.test(item.status),
          current: /pending/i.test(item.status),
        },
      ];

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('c.tx.title')} back="/activity" />

      <div className="animate-fade-up space-y-6">
        <div className="rounded-xl border border-border bg-surface p-6 text-center">
          <Amount value={item.total} asset={item.asset} direction={item.direction} size="hero" />
          <div className="mt-3 flex justify-center">
            <StatusPill status={item.status} />
          </div>
          <p className="mt-3 text-sm text-muted">
            <bdi>{f.dateTime(item.occurredAt)}</bdi>
          </p>
        </div>

        {/* Both parties, always — a record naming one side cannot say who paid
            whom, which is the first question anyone asks of a transaction. */}
        <dl className="divide-y divide-border rounded-xl border border-border">
          <Field label={t('c.tx.from')} value={item.from.name} detail={item.from.detail} self={item.from.isSelf} youLabel={t('c.tx.you')} />
          <Field label={t('c.tx.to')} value={item.to.name} detail={item.to.detail} self={item.to.isSelf} youLabel={t('c.tx.you')} />
          {item.note && <Field label={t('c.tx.note')} value={item.note} />}
          <Field label={t('c.tx.amount')} value={`${item.amount} ${item.asset}`} mono />
          <Field label={t('c.tx.fee')} value={`${item.fee} ${item.asset}`} mono />
          <Field label={t('c.tx.reference')} value={item.id.split('-')[0].toUpperCase()} mono />
          {item.entryId && <Field label={t('c.tx.ledger')} value={item.entryId} mono small />}
        </dl>

        {purchase && <PurchasePanel purchase={purchase} onDispute={() => setDisputing(true)} />}

        <section>
          <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">{t('c.tx.progress')}</h2>
          <div className="rounded-xl border border-border p-5">
            <Timeline steps={steps} />
          </div>
        </section>

        <div className="flex flex-col gap-2">
          <Button block variant="outline" loading={receipt === 'pending'} onClick={() => void fetchReceipt()}>
            {receipt === 'pending' ? (
              t('c.tx.receiptPreparing')
            ) : (
              <>
                <FileText className="h-4 w-4" aria-hidden /> {t('c.tx.receipt')}
              </>
            )}
          </Button>
          {receipt === 'failed' && (
            <p role="alert" className="text-center text-sm text-danger">
              {t('c.tx.receiptFailed')}
            </p>
          )}
          {receipt === 'slow' && (
            <p role="status" className="text-center text-sm text-muted">
              {t('c.tx.receiptSlow')}
            </p>
          )}

          {item.kind === 'payment' && item.direction === 'out' && (
            <Button
              block
              variant="ghost"
              onClick={() => router.push(`/send?to=${encodeURIComponent(item.to.detail?.startsWith('@') ? item.to.detail : item.to.name)}`)}
            >
              <Repeat2 className="h-4 w-4" aria-hidden /> {t('c.tx.sendAgain')}
            </Button>
          )}

          {/*
            Refund — screen 15, and the counterpart to "Send again". Offered only
            on a settled payment you *received*: it runs the ordinary send path
            in reverse, so the money has to actually be in your wallet. The
            server derives the idempotency key from this payment's id, so a
            double-tap replays the first refund instead of sending twice.
          */}
          {item.kind === 'payment' && item.direction === 'in' && item.status === 'settled' && (
            <>
              <Button block variant="ghost" className="text-danger" loading={refunding} onClick={() => void refund()}>
                <Undo2 className="h-4 w-4" aria-hidden /> {t('c.tx.refund', { amount: item.amount, asset: item.asset })}
              </Button>
              {refundNote && (
                <p role="status" className="text-center text-sm text-success">
                  {refundNote}
                </p>
              )}
              {refundError && <ErrorState message={refundError} />}
            </>
          )}
        </div>
      </div>

      <OpenDisputeDialog payment={purchase} open={disputing} onClose={() => setDisputing(false)} />
    </div>
  );
}

/**
 * What a purchase from a business allows: a dispute while one can be opened,
 * the open dispute once there is one, and plainly why not otherwise — a window
 * that has closed, or nothing left of the payment to dispute.
 */
function PurchasePanel({ purchase: p, onDispute }: { purchase: CustomerPayment; onDispute: () => void }) {
  const t = useT();
  const f = useFmt();
  const nothingLeft = Number(p.disputable) === 0;
  const windowClosed = p.disputeWindowEndsAt !== null && Date.parse(p.disputeWindowEndsAt) <= Date.now();
  const refunded = Number(p.refunded) > 0;

  return (
    <section aria-labelledby="purchase-title" className="rounded-xl border border-border bg-surface p-5" data-testid="purchase-panel">
      <div className="flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
          <ShoppingBag className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="purchase-title" className="font-semibold">
            {t('c.tx.purchaseTitle', { name: p.merchant.name })}
          </h2>
          {p.description && (
            <p className="text-sm text-muted">
              <bdi>{p.description}</bdi>
            </p>
          )}
          {refunded && <p className="mt-1 text-sm text-success">{t('c.tx.refundedPart', { amount: p.refunded, asset: p.asset })}</p>}
        </div>
      </div>

      <div className="mt-4 border-t border-border pt-4">
        {p.dispute ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>{t('c.tx.disputing')}</span>
              <DisputeStatePill state={p.dispute.state} />
            </div>
            <Link href={`/disputes/${p.dispute.id}`} className="inline-flex items-center gap-1 text-sm font-semibold text-primary hover:underline">
              {t('c.disp.view')}
              <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
            </Link>
          </div>
        ) : windowClosed ? (
          <p className="text-sm text-muted">{t('c.tx.windowClosed', { date: f.date(p.disputeWindowEndsAt) })}</p>
        ) : nothingLeft ? (
          <p className="text-sm text-muted">{t('c.tx.nothingLeft')}</p>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted">{t('c.tx.disputeBody', { date: f.date(p.disputeWindowEndsAt) })}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="outline" onClick={onDispute} data-testid="open-dispute">
                <ShieldAlert className="h-4 w-4" aria-hidden />
                {t('c.tx.dispute')}
              </Button>
              <Link href="/disputes" className={cn('text-sm font-medium text-muted hover:text-text hover:underline')}>
                {t('c.tx.allDisputes')}
              </Link>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function Field({
  label,
  value,
  detail,
  self,
  youLabel,
  mono,
  small,
}: {
  label: string;
  value: string;
  detail?: string | null;
  self?: boolean;
  youLabel?: string;
  mono?: boolean;
  small?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 p-4">
      <dt className="shrink-0 text-sm text-muted">{label}</dt>
      <dd className="min-w-0 text-end">
        <bdi dir={mono ? 'ltr' : undefined} className={cn('break-all', mono && 'font-mono', small ? 'text-xs' : 'text-sm')}>
          {value}
        </bdi>
        {self && youLabel && <span className="ms-2 text-xs text-muted">{youLabel}</span>}
        {detail && (
          <p className="text-xs text-muted">
            <bdi>{detail}</bdi>
          </p>
        )}
      </dd>
    </div>
  );
}

/**
 * A wire's full lifecycle, including steps that have not happened.
 *
 * Showing only what has occurred leaves the user wondering what else can — and
 * "then it settles, or it comes back" is reassuring rather than alarming.
 */
function buildTransferTimeline(tr: Transfer): TimelineStep[] {
  const history = tr.timeline ?? [];
  const at = (s: string) => history.find((h) => h.status === s)?.at ?? null;
  const reached = (s: string) => history.some((h) => h.status === s);

  const terminal = ['settled', 'returned', 'failed'].find((s) => reached(s));
  const planned = tr.rail === 'wire' ? ['initiated', 'processing', terminal ?? 'settled'] : ['initiated', terminal ?? 'settled'];

  return planned.map((status) => ({
    status,
    at: at(status),
    reason: history.find((h) => h.status === status)?.reason ?? null,
    done: reached(status),
    current: !reached(status) && !terminal,
  }));
}
