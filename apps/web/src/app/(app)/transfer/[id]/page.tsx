'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { Ban } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import {
  Amount,
  ErrorState,
  RowSkeleton,
  StatusPill,
  Timeline,
  formatDateTime,
  type TimelineStep,
} from '@/components/pay/shared';
import { payments, type Transfer } from '@/lib/payments';
import { pk, usePaymentAction, useTransfer } from '@/lib/use-payments';
import { ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';

const TERMINAL = ['settled', 'returned', 'failed'];

/**
 * `/transfer/[id]` — track a bank transfer (web screen 32).
 *
 * ## Polling stops at a terminal state
 *
 * A wire moves through `initiated → processing → settled|returned`, so the page
 * refreshes while it is in flight and then stops. Polling forever would keep a
 * tab making requests for a transfer that finished last week; not polling at all
 * would leave someone staring at "processing" long after it landed.
 */
export default function TransferStatusPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  // The query stops polling by itself once the status is terminal, so a tab
  // left open on a settled wire is not still making requests next week.
  const { transfer, error } = useTransfer(id);
  const { run } = usePaymentAction();
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const cancel = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      // Through `run`, so the balance and the feed refresh too — the hold is
      // released, which changes what is spendable right now.
      await run(() => payments.cancelTransfer(id), [pk.transfer(id), pk.transfers]);
    } catch (e) {
      setCancelError(e instanceof ApiError ? e.message : t('p.ts.cancelFailed'));
    } finally {
      setCancelling(false);
    }
  };

  if (error) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('p.ts.title')} back="/activity" />
        <ErrorState message={error} />
      </div>
    );
  }

  if (!transfer) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('p.ts.title')} back="/activity" />
        <RowSkeleton rows={4} />
      </div>
    );
  }

  const done = TERMINAL.includes(transfer.status);
  const steps = buildSteps(transfer);

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.ts.title')} back="/activity" />

      <div className="animate-fade-up space-y-6">
        <div className="rounded-xl border border-border bg-surface p-6 text-center">
          <Amount value={transfer.amount} asset={transfer.asset} size="hero" />
          <div className="mt-3 flex justify-center">
            <StatusPill status={transfer.status} />
          </div>
          <p className="mt-3 font-medium">{transfer.beneficiary.title}</p>
          {/* `formatted` is the IBAN in readable groups — the form it is checked
              against when someone compares it to a bank statement. */}
          <p className="font-mono text-xs text-muted" dir="ltr">
            {transfer.beneficiary.formatted || transfer.beneficiary.iban}
          </p>
          {transfer.beneficiary.bank && (
            <p className="text-xs text-muted">{transfer.beneficiary.bank}</p>
          )}
          {!done && transfer.etaAt && (
            <p className="mt-3 text-sm text-muted" aria-live="polite">
              {t('p.ts.eta', { when: formatDateTime(transfer.etaAt) })}
            </p>
          )}
          {transfer.status === 'failed' && transfer.failureReason && (
            <p className="mt-3 text-sm text-danger">{transfer.failureReason}</p>
          )}
        </div>

        <div className="rounded-xl border border-border p-5">
          <Timeline steps={steps} />
        </div>

        {/*
          Cancel — screen 32's "cancel (if allowed)". The window is real, not a
          policy: `initiated` means the hold is posted but the rail has not
          taken the instruction. From `processing` on, an outside system has it
          and the honest answer is that it cannot be pulled back.
        */}
        {transfer.status === 'initiated' && (
          <div className="rounded-xl border border-border p-4">
            <Button
              block
              variant="ghost"
              className="text-danger"
              loading={cancelling}
              onClick={() => void cancel()}
            >
              <Ban className="h-4 w-4" aria-hidden /> {t('p.ts.cancel')}
            </Button>
            <p className="mt-2 text-center text-xs text-muted">
              {t('p.ts.cancelHint')}
            </p>
            {cancelError && <ErrorState message={cancelError} />}
          </div>
        )}

        {transfer.status === 'returned' && (
          <div className="rounded-lg border border-warning/30 bg-warning/8 p-4 text-sm">
            {/* The reassurance that matters most on this screen: a returned
                transfer costs nothing, fee included. */}
            {t('p.ts.returned')}
          </div>
        )}

        <div className="flex flex-col gap-2">
          <Link href={`/activity/${transfer.id}`}>
            <Button block variant="outline">
              {t('p.ts.receipt')}
            </Button>
          </Link>
          <Link href="/transfer/bank">
            <Button block variant="ghost">
              {t('p.ts.another')}
            </Button>
          </Link>
        </div>
      </div>
    </div>
  );
}

function buildSteps(t: Transfer): TimelineStep[] {
  const history = t.timeline ?? [];
  const at = (s: string) => history.find((h) => h.status === s)?.at ?? null;
  const reached = (s: string) => history.some((h) => h.status === s);
  const terminal = TERMINAL.find((s) => reached(s));

  const planned =
    t.rail === 'wire'
      ? ['initiated', 'processing', terminal ?? 'settled']
      : ['initiated', terminal ?? 'settled'];

  return planned.map((status) => ({
    status,
    at: at(status),
    reason: history.find((h) => h.status === status)?.reason ?? null,
    done: reached(status),
    // Exactly one step is "current": the first unreached one, and only while
    // the transfer is still moving.
    current:
      !reached(status) && !terminal && planned.findIndex((s) => !reached(s)) === planned.indexOf(status),
  }));
}
