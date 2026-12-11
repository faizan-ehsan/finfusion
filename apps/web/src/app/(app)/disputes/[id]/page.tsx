'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { CheckCircle2, Clock, CreditCard, FileUp, Gavel, Send, Undo2, Wallet, XCircle } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorState, RowSkeleton } from '@/components/pay/shared';
import { DisputeReasonText, DisputeStatePill } from '@/components/customer/parts';
import { DisputeThread } from '@/components/disputes/dispute-thread';
import { Money, Notice, TextArea } from '@/components/merchant/ui';
import { saveDocument } from '@/lib/merchant-api';
import { ApiError, fetchDocument } from '@/lib/api';
import {
  checkout,
  checkoutErrorText,
  disputeFilePath,
  DISPUTE_FILE_MAX_BYTES,
  DISPUTE_FILE_TYPES,
  uploadMyDisputeFile,
  type CustomerDisputeDetail,
  type DisputeState,
  type DisputeThreadItem,
} from '@/lib/checkout';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

/**
 * `/disputes/[id]` — one dispute, as the customer sees it (M06, P6.11).
 *
 * What it is about (the payment, the reason, the customer's own words), where
 * it stands (who is waiting on whom, and until when), the thread with the
 * business, and what the customer may do now. The controls come from the
 * dispute's `actions`, never from guessing at its state: a chargeback cannot be
 * withdrawn here, and a decided dispute takes no more messages.
 *
 * The outcome is told from the customer's side. The service names it from the
 * business's — `lost` is the business losing — so this screen never prints the
 * raw state.
 */
export default function DisputePage() {
  const { id } = useParams<{ id: string }>();
  const t = useT();
  const [d, setD] = useState<CustomerDisputeDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setD(await checkout.myDispute(id));
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 400)) setMissing(true);
      else setError(checkoutErrorText(t, e));
    }
  }, [id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function withdraw() {
    if (!d) return;
    try {
      setD(await checkout.withdrawDispute(d.id));
      setNotice(t('c.disp.withdrawnNote'));
    } catch (e) {
      setError(checkoutErrorText(t, e));
    } finally {
      setWithdrawing(false);
    }
  }

  if (missing) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <PageHeader title={t('c.disp.title')} back="/disputes" />
        <ErrorState message={t('c.disp.notFound')} />
      </div>
    );
  }

  if (!d) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <PageHeader title={t('c.disp.title')} back="/disputes" />
        {error ? <ErrorState message={error} onRetry={() => void load()} /> : <RowSkeleton rows={6} />}
      </div>
    );
  }

  const name = d.merchant?.name ?? t('c.disp.aBusiness');

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('c.disp.withName', { name })} back="/disputes" />

      <div className="animate-fade-up space-y-6">
        <div className="rounded-xl border border-border bg-surface p-6 text-center">
          <Money value={d.amount} asset={d.asset} strong className="text-4xl" />
          <div className="mt-3 flex justify-center">
            <DisputeStatePill state={d.state} />
          </div>
          <p className="mt-3 text-sm text-muted">
            <DisputeReasonText code={d.reasonCode} />
          </p>
        </div>

        {notice && (
          <Notice tone="success">
            <span role="status">{notice}</span>
          </Notice>
        )}
        {error && <ErrorState message={error} />}

        <StandingPanel d={d} name={name} />

        <Facts d={d} />

        <section aria-labelledby="thread-title" className="rounded-xl border border-border bg-surface p-5">
          <h2 id="thread-title" className="font-semibold">
            {t('c.disp.thread')}
          </h2>
          <p className="mb-4 text-sm text-muted">{t('c.disp.threadBody', { name })}</p>
          <Thread d={d} name={name} />
          {d.actions.includes('respond') || d.actions.includes('upload') ? (
            <Composer d={d} onSent={(next, msg) => {
              setD(next);
              setNotice(msg);
            }} />
          ) : (
            <p className="mt-5 border-t border-border pt-4 text-sm text-muted">{d.active ? t('c.disp.waitNote') : t('c.disp.closedNote')}</p>
          )}
        </section>

        {d.actions.includes('withdraw') && (
          <div className="flex flex-col items-start gap-2 rounded-xl border border-border p-5">
            <p className="text-sm text-muted">{t('c.disp.withdrawHint', { name })}</p>
            <Button variant="ghost" className="text-danger" onClick={() => setWithdrawing(true)} data-testid="withdraw-dispute">
              <Undo2 className="h-4 w-4" aria-hidden />
              {t('c.disp.withdraw')}
            </Button>
          </div>
        )}
        {d.active && d.source === 'chargeback' && <Notice tone="info">{t('c.disp.chargebackNote')}</Notice>}
      </div>

      <ConfirmDialog
        open={withdrawing}
        tone="danger"
        title={t('c.disp.withdrawTitle')}
        description={t('c.disp.withdrawBody', { name })}
        confirmLabel={t('c.disp.withdraw')}
        cancelLabel={t('action.cancel')}
        onConfirm={withdraw}
        onCancel={() => setWithdrawing(false)}
      />
    </div>
  );
}

/** Who is waiting on whom — or, once decided, what was decided and why. */
function StandingPanel({ d, name }: { d: CustomerDisputeDetail; name: string }) {
  const t = useT();
  const f = useFmt();

  if (d.state === 'lost') {
    const why: MessageKey | null = d.decidedBy === 'merchant' ? 'c.disp.byMerchant' : d.decidedBy === 'deadline' ? 'c.disp.byDeadline' : d.decidedBy === 'platform' ? 'c.disp.byPlatform' : null;
    return (
      <Outcome tone="success" icon={<CheckCircle2 className="h-6 w-6" aria-hidden />} title={t('c.disp.outcome.lost')}>
        <p>{t('c.disp.outcome.lostBody', { amount: d.repaid, asset: d.asset })}</p>
        {why && <p className="mt-1 text-muted">{t(why, { name })}</p>}
        <Note text={d.decisionNote} />
      </Outcome>
    );
  }
  if (d.state === 'won') {
    return (
      <Outcome tone="muted" icon={<XCircle className="h-6 w-6" aria-hidden />} title={t('c.disp.outcome.won', { name })}>
        <p>{t('c.disp.outcome.wonBody')}</p>
        <Note text={d.decisionNote} />
      </Outcome>
    );
  }
  if (d.state === 'withdrawn') {
    return (
      <Outcome tone="muted" icon={<Undo2 className="h-6 w-6" aria-hidden />} title={t('c.disp.outcome.withdrawn')}>
        <p>{t('c.disp.outcome.withdrawnBody', { name })}</p>
      </Outcome>
    );
  }
  if (d.state === 'review') {
    return (
      <Outcome tone="info" icon={<Gavel className="h-6 w-6" aria-hidden />} title={t('c.disp.state.review')}>
        <p>{t('c.disp.reviewing', { name })}</p>
        <p className="mt-1 text-muted">{t('c.disp.held', { amount: d.amount, asset: d.asset, name })}</p>
      </Outcome>
    );
  }
  return (
    <Outcome tone="warning" icon={<Clock className="h-6 w-6" aria-hidden />} title={t(d.state === 'open' ? 'c.disp.state.open' : 'c.disp.state.evidence')}>
      <p>{t('c.disp.dueBy', { name, date: f.dateTime(d.evidenceDueAt) })}</p>
      <p className="mt-1 text-muted">{t('c.disp.held', { amount: d.amount, asset: d.asset, name })}</p>
    </Outcome>
  );
}

function Outcome({ tone, icon, title, children }: { tone: 'success' | 'muted' | 'info' | 'warning'; icon: React.ReactNode; title: string; children: React.ReactNode }) {
  const styles = {
    success: 'border-success/30 bg-success/8 text-success',
    muted: 'border-border bg-surface-2/60 text-muted',
    info: 'border-primary/30 bg-primary/5 text-primary',
    warning: 'border-warning/40 bg-warning/10 text-warning',
  } as const;
  return (
    <section role="status" className={cn('flex items-start gap-3 rounded-xl border p-4', styles[tone])} data-testid="dispute-standing">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0 text-sm text-text">
        <h2 className="font-semibold">{title}</h2>
        <div className="mt-1">{children}</div>
      </div>
    </section>
  );
}

function Note({ text }: { text: string | null }) {
  const t = useT();
  if (!text) return null;
  return (
    <blockquote className="mt-3 border-s-2 border-border ps-3 text-muted">
      <p className="text-xs font-semibold uppercase tracking-wider">{t('c.disp.note')}</p>
      <p className="mt-0.5 whitespace-pre-line">
        <bdi>{text}</bdi>
      </p>
    </blockquote>
  );
}

function Facts({ d }: { d: CustomerDisputeDetail }) {
  const t = useT();
  const f = useFmt();
  const method =
    d.payment.method === 'wallet' ? (
      <span className="inline-flex items-center gap-1.5">
        <Wallet className="h-4 w-4 text-muted" aria-hidden />
        {t('checkout.mandateWallet')}
      </span>
    ) : (
      <span className="inline-flex items-center gap-1.5">
        <CreditCard className="h-4 w-4 text-muted" aria-hidden />
        {t('checkout.mandateCard', { last4: d.payment.card?.last4 ?? '????' })}
      </span>
    );
  return (
    <dl className="divide-y divide-border rounded-xl border border-border">
      <Row label={t('c.disp.payment')}>
        <Money value={d.payment.amount} asset={d.asset} />
        <span className="block text-xs text-muted">{d.payment.paidAt ? t('c.disp.paidOn', { date: f.dateTime(d.payment.paidAt) }) : '—'}</span>
      </Row>
      {d.payment.description && (
        <Row label={t('c.disp.for')}>
          <bdi>{d.payment.description}</bdi>
        </Row>
      )}
      <Row label={t('c.disp.paidWith')}>{method}</Row>
      <Row label={t('c.disp.openedOn')}>
        <bdi>{f.dateTime(d.createdAt)}</bdi>
        {d.source === 'chargeback' && <span className="block text-xs text-muted">{t('c.disp.viaCard')}</span>}
      </Row>
      <Row label={t('c.disp.yourWords')}>
        <span className="whitespace-pre-line">
          <bdi>{d.reason}</bdi>
        </span>
      </Row>
    </dl>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 p-4 text-sm">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 text-end">{children}</dd>
    </div>
  );
}

const STATE_EVENT: Record<DisputeState, MessageKey> = {
  open: 'c.disp.event.open',
  evidence: 'c.disp.event.evidence',
  review: 'c.disp.event.review',
  lost: 'c.disp.event.lost',
  won: 'c.disp.event.won',
  withdrawn: 'c.disp.event.withdrawn',
};

function Thread({ d, name }: { d: CustomerDisputeDetail; name: string }) {
  const t = useT();
  const f = useFmt();
  return (
    <DisputeThread<DisputeThreadItem>
      items={d.thread}
      viewer="customer"
      label={t('c.disp.thread')}
      testId="dispute-thread"
      partyLabel={(party) =>
        party === 'customer' ? t('c.disp.party.you') : party === 'merchant' ? name : party === 'platform' ? t('c.disp.party.platform') : t('c.disp.party.system')
      }
      stateLine={(it) => t(STATE_EVENT[it.state!.to])}
      time={(iso) => f.dateTime(iso)}
      download={async (item) => saveDocument(await fetchDocument(disputeFilePath(d.id, item.id)), item.file?.name ?? 'evidence')}
      downloadLabel={(file) => t('c.disp.downloadFile', { file })}
      sizeLabel={(size) => t('c.disp.fileKb', { size })}
      errorText={(e) => checkoutErrorText(t, e)}
    />
  );
}

function Composer({ d, onSent }: { d: CustomerDisputeDetail; onSent: (next: CustomerDisputeDetail, message: string) => void }) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileNote, setFileNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canUpload = d.actions.includes('upload');
  const fileProblem = file
    ? !(DISPUTE_FILE_TYPES as readonly string[]).includes(file.type)
      ? t('c.disp.fileType')
      : file.size > DISPUTE_FILE_MAX_BYTES
        ? t('c.disp.fileSize')
        : null
    : null;

  async function send() {
    setBusy(true);
    setError(null);
    try {
      let next = d;
      if (message.trim()) next = await checkout.disputeMessage(d.id, { message: message.trim() });
      if (file && !fileProblem) next = await uploadMyDisputeFile(d.id, file, fileNote);
      setMessage('');
      setFile(null);
      setFileNote('');
      if (fileRef.current) fileRef.current.value = '';
      onSent(next, t('c.disp.sent'));
    } catch (e) {
      setError(checkoutErrorText(t, e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-5 space-y-3 border-t border-border pt-4">
      <TextArea
        label={t('c.disp.message')}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        maxLength={4000}
        rows={3}
        hint={t('c.disp.messageHint')}
        data-testid="dispute-message"
      />
      {canUpload && (
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="dispute-file">
            {t('c.disp.file')}
          </label>
          <input
            ref={fileRef}
            id="dispute-file"
            type="file"
            accept={DISPUTE_FILE_TYPES.join(',')}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="block w-full text-sm file:me-3 file:rounded-md file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-sm file:font-medium"
            aria-describedby="dispute-file-hint"
          />
          <p id="dispute-file-hint" className={cn('text-xs', fileProblem ? 'text-danger' : 'text-muted')} role={fileProblem ? 'alert' : undefined}>
            {fileProblem ?? t('c.disp.fileHint')}
          </p>
          {file && !fileProblem && <Field label={t('c.disp.fileNote')} value={fileNote} onChange={(e) => setFileNote(e.target.value)} maxLength={500} />}
        </div>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      <Button onClick={() => void send()} loading={busy} disabled={(!message.trim() && !file) || fileProblem !== null} data-testid="dispute-send">
        {file ? <FileUp className="h-4 w-4" aria-hidden /> : <Send className="h-4 w-4 rtl:-scale-x-100" aria-hidden />}
        {t('c.disp.send')}
      </Button>
    </div>
  );
}
