'use client';

import { useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Check, FileUp, Flag, Gavel, Send } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { getAccessToken } from '@/lib/api';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, saveDocument, uploadDisputeFile, type DisputeDetail, type DisputeThreadItem } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DateText, DefinitionList, LinkButton, Modal, Money, Mono, Notice, Panel, PortalPage, StatusBadge, TextArea, useErrorText } from '@/components/merchant/ui';
import { DueIn, ReasonLabel } from '@/components/merchant/disputes';
import { DisputeThread } from '@/components/disputes/dispute-thread';

/**
 * Screen #27 — one dispute: what the customer says, the money it froze and
 * where from, the deadline, and the thread between the customer, the business
 * and FinFusion. The business answers with a message and evidence (PDF, PNG,
 * JPEG or plain text, up to 4 MB each), then submits it for review — or accepts the dispute,
 * which returns the money now and adds the 15.00 fee.
 *
 * In test mode the review can be decided here, won or lost, to see both ends.
 */

const MAX_FILE = 4 * 1024 * 1024;
/** What the service accepts (`FILE_TYPES` in disputes.service.ts) — it checks the first bytes too. */
const TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'text/plain'];

export default function DisputePage() {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id: disputeId } = useParams<{ id: string }>();
  const { id, mode, can } = useM();
  const q = useMQ(['dispute', disputeId], (m, md) => merchantApi.dispute(m, md, disputeId));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | 'submit' | 'accept' | 'decide'>(null);
  const d = q.data;
  const respond = can('disputes:respond');

  async function act(name: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await client.invalidateQueries({ queryKey: ['m', id] });
      if (done) setNotice(done);
      setConfirm(null);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  if (q.error) return <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />;
  if (!d) return <RowSkeleton rows={6} />;

  const can_ = (a: DisputeDetail['actions'][number]) => respond && d.actions.includes(a);
  const awaiting = d.state === 'open' || d.state === 'evidence';

  return (
    <PortalPage
      title={t('m.disp.titleOne', { amount: d.amount, asset: d.asset })}
      description={<ReasonLabel code={d.reasonCode} />}
      perm="disputes:read"
      back={{ href: '/m/disputes', label: t('m.disp.title') }}
      badge={<StatusBadge status={d.state} />}
      actions={
        <>
          {can_('submit') && (
            <Button size="sm" onClick={() => setConfirm('submit')}>
              <Send className="h-4 w-4" aria-hidden />
              {t('m.disp.submit')}
            </Button>
          )}
          {can_('accept') && (
            <Button size="sm" variant="ghost" className="text-danger" onClick={() => setConfirm('accept')}>
              <Flag className="h-4 w-4" aria-hidden />
              {t('m.disp.accept')}
            </Button>
          )}
          {mode === 'test' && d.state === 'review' && can('developers:manage') && (
            <Button size="sm" variant="outline" onClick={() => setConfirm('decide')}>
              <Gavel className="h-4 w-4" aria-hidden />
              {t('m.disp.decideTest')}
            </Button>
          )}
        </>
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {error && !confirm && <Notice tone="danger">{error}</Notice>}
      {awaiting && d.active && (
        <Notice tone="warning" title={t('m.disp.answerBy')} action={<DueIn iso={d.evidenceDueAt} />}>
          <DateText iso={d.evidenceDueAt} time /> — {t('m.disp.answerByBody')}
        </Notice>
      )}
      {d.state === 'review' && <Notice tone="info" title={t('m.disp.inReview')}>{t('m.disp.inReviewBody')}</Notice>}
      {(d.state === 'won' || d.state === 'lost' || d.state === 'withdrawn') && (
        <Notice tone={d.state === 'lost' ? 'danger' : 'success'} title={t(`m.disp.outcome.${d.state}` as MessageKey)}>
          {d.decisionNote ? <bdi>{d.decisionNote}</bdi> : t(`m.disp.outcomeBody.${d.state}` as MessageKey)}
        </Notice>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="min-w-0 space-y-6">
          <Panel title={t('m.disp.claim')}>
            <blockquote className="border-s-4 border-warning/50 ps-4 text-sm">
              <bdi className="whitespace-pre-line">{d.reason}</bdi>
            </blockquote>
            <p className="mt-2 text-xs text-muted">
              {t(`m.disp.source.${d.source}` as MessageKey)} · <DateText iso={d.createdAt} time />
            </p>
          </Panel>
          <Panel title={t('m.disp.thread')} description={t('m.disp.threadBody')}>
            <Thread items={d.thread} disputeId={d.id} />
            {(can_('respond') || can_('upload')) && <Composer dispute={d} onSent={(msg) => setNotice(msg)} />}
          </Panel>
        </div>
        <div className="space-y-6">
          <MoneyPanel d={d} />
          <Panel title={t('m.disp.payment')}>
            <DefinitionList
              className="sm:grid-cols-1"
              items={[
                { label: t('m.common.amount'), value: <Money value={d.payment.amount} asset={d.asset} strong /> },
                { label: t('m.common.method'), value: d.payment.card ? <span>{t('m.method.card')} <Mono>•••• {d.payment.card.last4}</Mono></span> : t(`m.method.${d.payment.method}` as MessageKey) },
                { label: t('m.common.reference'), value: d.payment.orderReference ? <Mono>{d.payment.orderReference}</Mono> : '—' },
                { label: t('m.common.description'), value: d.payment.description ? <bdi>{d.payment.description}</bdi> : '—', hidden: !d.payment.description },
                { label: t('m.disp.paidOn'), value: <DateText iso={d.payment.paidAt} time /> },
              ]}
            />
            <LinkButton href={`/m/payments/${d.paymentId}`} variant="ghost" className="-ms-3 mt-2">
              {t('m.disp.openPayment')}
            </LinkButton>
          </Panel>
        </div>
      </div>

      <Modal
        open={confirm === 'submit'}
        title={t('m.disp.submitTitle')}
        description={t('m.disp.submitBody')}
        onClose={() => setConfirm(null)}
        busy={busy !== null}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy !== null}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void act('submit', () => merchantApi.submitDispute(id!, mode, d.id), t('m.disp.submitted'))} loading={busy === 'submit'}>
              {t('m.disp.submit')}
            </Button>
          </>
        }
      >
        {error && confirm === 'submit' && <Notice tone="danger">{error}</Notice>}
      </Modal>
      <Modal
        open={confirm === 'accept'}
        title={t('m.disp.acceptTitle')}
        description={t('m.disp.acceptBody', { amount: d.amount, fee: d.money.disputeFee, asset: d.asset })}
        onClose={() => setConfirm(null)}
        busy={busy !== null}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy !== null}>
              {t('m.common.cancel')}
            </Button>
            <Button variant="destructive" onClick={() => void act('accept', () => merchantApi.acceptDispute(id!, mode, d.id), t('m.disp.accepted'))} loading={busy === 'accept'}>
              {t('m.disp.accept')}
            </Button>
          </>
        }
      >
        {error && confirm === 'accept' && <Notice tone="danger">{error}</Notice>}
      </Modal>
      {confirm === 'decide' && (
        <DecideDialog
          busy={busy}
          error={error}
          onClose={() => setConfirm(null)}
          onDecide={(outcome, note) => void act('decide-' + outcome, () => merchantApi.testDecide(id!, d.id, { outcome, note: note || undefined }), t(`m.disp.outcome.${outcome}` as MessageKey))}
        />
      )}
    </PortalPage>
  );
}

function MoneyPanel({ d }: { d: DisputeDetail }) {
  const t = useT();
  const m = d.money;
  const nz = (v: string) => /[1-9]/.test(v);
  return (
    <Panel title={t('m.disp.money')} description={t(`m.disp.moneyState.${m.state}` as MessageKey)}>
      <dl className="space-y-1.5 text-sm">
        <div className="flex justify-between gap-2">
          <dt className="text-muted">{t('m.disp.frozenNow')}</dt>
          <dd>
            <Money value={m.frozen} asset={d.asset} strong />
          </dd>
        </div>
        {(['reserve', 'pending', 'settled'] as const)
          .filter((k) => nz(m.frozenFrom[k]))
          .map((k) => (
            <div key={k} className="flex justify-between gap-2 ps-3 text-xs">
              <dt className="text-muted">{t(`m.disp.from.${k}` as MessageKey)}</dt>
              <dd>
                <Money value={m.frozenFrom[k]} asset={d.asset} />
              </dd>
            </div>
          ))}
        {nz(m.feeBack) && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">{t('m.disp.feeBack')}</dt>
            <dd>
              <Money value={m.feeBack} asset={d.asset} />
            </dd>
          </div>
        )}
        {nz(m.unfrozen) && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">{t('m.disp.unfrozen')}</dt>
            <dd>
              <Money value={m.unfrozen} asset={d.asset} />
            </dd>
          </div>
        )}
        {nz(m.repaid) && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">{t('m.disp.repaid')}</dt>
            <dd>
              <Money value={m.repaid} asset={d.asset} />
            </dd>
          </div>
        )}
        <div className="flex justify-between gap-2 border-t border-border pt-1.5">
          <dt className="text-muted">{t('m.disp.feeIfLost')}</dt>
          <dd>
            <Money value={m.disputeFee} asset={d.asset} />
          </dd>
        </div>
        {nz(m.disputeFeePaid) && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">{t('m.disp.feePaid')}</dt>
            <dd>
              <Money value={m.disputeFeePaid} asset={d.asset} />
            </dd>
          </div>
        )}
      </dl>
    </Panel>
  );
}

function Thread({ items, disputeId }: { items: DisputeThreadItem[]; disputeId: string }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  return (
    <DisputeThread<DisputeThreadItem>
      items={items}
      viewer="merchant"
      label={t('m.disp.thread')}
      testId="dispute-thread"
      partyLabel={(party) => t(`m.disp.party.${party}` as MessageKey)}
      stateLine={(it) => (
        <>
          {it.state!.from ? `${t(`m.status.${it.state!.from}` as MessageKey)} → ` : ''}
          {t(`m.status.${it.state!.to}` as MessageKey)}
        </>
      )}
      time={(iso) => <DateText iso={iso} time />}
      download={async (item) => saveDocument(await merchantApi.disputeFile(id!, mode, disputeId, item.id), item.file?.name ?? 'evidence')}
      downloadLabel={(file) => t('m.disp.downloadFile', { file })}
      sizeLabel={(size) => t('m.disp.fileKb', { size })}
      errorText={errorText}
    />
  );
}

function Composer({ dispute: d, onSent }: { dispute: DisputeDetail; onSent: (msg: string) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const fileRef = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileNote, setFileNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileProblem = file ? (!TYPES.includes(file.type) ? t('m.disp.fileType') : file.size > MAX_FILE ? t('m.disp.fileSize') : null) : null;

  async function send() {
    setBusy(true);
    setError(null);
    try {
      if (message.trim()) await merchantApi.disputeMessage(id!, mode, d.id, { message: message.trim() });
      if (file && !fileProblem) await uploadDisputeFile(id!, mode, d.id, file, fileNote, getAccessToken());
      await client.invalidateQueries({ queryKey: ['m', id] });
      setMessage('');
      setFile(null);
      setFileNote('');
      if (fileRef.current) fileRef.current.value = '';
      onSent(t('m.disp.sent'));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-5 space-y-3 border-t border-border pt-4">
      <TextArea label={t('m.disp.yourAnswer')} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={2000} rows={3} hint={t('m.disp.yourAnswerHint')} />
      {d.actions.includes('upload') && (
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="dispute-file">
            {t('m.disp.evidence')}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              id="dispute-file"
              type="file"
              accept="application/pdf,image/png,image/jpeg,text/plain"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="text-sm file:me-3 file:rounded-md file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-sm file:font-medium"
              aria-describedby="dispute-file-hint"
            />
            {file && !fileProblem && <Check className="h-4 w-4 text-success" aria-hidden />}
          </div>
          <p id="dispute-file-hint" className={cn('text-xs', fileProblem ? 'text-danger' : 'text-muted')} role={fileProblem ? 'alert' : undefined}>
            {fileProblem ?? t('m.disp.evidenceHint')}
          </p>
          {file && !fileProblem && <Field label={t('m.disp.fileNote')} value={fileNote} onChange={(e) => setFileNote(e.target.value)} maxLength={200} hint={t('m.common.optional')} />}
        </div>
      )}
      {error && <Notice tone="danger">{error}</Notice>}
      <Button onClick={() => void send()} loading={busy} disabled={(!message.trim() && !file) || fileProblem !== null}>
        <FileUp className="h-4 w-4" aria-hidden />
        {t('m.disp.send')}
      </Button>
    </div>
  );
}

function DecideDialog({ busy, error, onClose, onDecide }: { busy: string | null; error: string | null; onClose: () => void; onDecide: (o: 'won' | 'lost', note: string) => void }) {
  const t = useT();
  const [note, setNote] = useState('');
  return (
    <Modal
      open
      title={t('m.disp.decideTest')}
      description={t('m.disp.decideBody')}
      onClose={onClose}
      busy={busy !== null}
      footer={
        <>
          <Button variant="outline" onClick={() => onDecide('lost', note.trim())} loading={busy === 'decide-lost'} disabled={busy !== null}>
            {t('m.disp.decideLost')}
          </Button>
          <Button onClick={() => onDecide('won', note.trim())} loading={busy === 'decide-won'} disabled={busy !== null}>
            {t('m.disp.decideWon')}
          </Button>
        </>
      }
    >
      <TextArea label={t('m.disp.decisionNote')} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} hint={t('m.common.optional')} />
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
