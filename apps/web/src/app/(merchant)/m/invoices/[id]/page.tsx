'use client';

import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Ban, BellRing, Banknote, Download, ExternalLink, Pencil, Send, Trash2 } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, saveDocument, type InvoiceDetail, type InvoiceTimelineEntry } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { RowSkeleton } from '@/components/pay/shared';
import {
  ApiErrorNotice,
  CopyValue,
  DataTable,
  DateText,
  DefinitionList,
  LinkButton,
  Modal,
  Money,
  Mono,
  Notice,
  Panel,
  PortalPage,
  SelectField,
  StatusBadge,
  TextArea,
  useErrorText,
  type Column,
} from '@/components/merchant/ui';
import { InvoiceEditor, customerBody, dueBody, editorFromInvoice, sharedPatch, type EditorValue } from '@/components/merchant/invoice-editor';

/**
 * Screen #17 — one invoice, through its life: a draft is edited, sent or
 * deleted; a sent one is reminded, paid (through its link, or recorded by hand
 * for cash or a bank transfer), or voided. The PDF is the service's own; the
 * timeline is everything that happened to it, in order.
 */

const AMOUNT = /^\d{1,12}(\.\d{1,3})?$/;
const MANUAL_METHODS = ['bank_transfer', 'cash', 'cheque', 'other'] as const;
const KNOWN_EVENTS = new Set(['created', 'edited', 'sent', 'viewed', 'reminder_sent', 'voided', 'manual_payment', 'manual_payment_removed', 'overdue', 'paid', 'partially_paid', 'payment_after_close']);

type Dialog = null | 'pay' | 'void' | 'delete';

/** The service names an unlabelled tax "Tax"; that word is shown in the reader's language instead. */
function taxName(label: string | null, fallback: string): string {
  return !label || label === 'Tax' ? fallback : label;
}

export default function InvoicePage() {
  const t = useT();
  const router = useRouter();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id: invoiceId } = useParams<{ id: string }>();
  const { id, mode, can } = useM();
  const q = useMQ(['invoice', invoiceId], (m, md) => merchantApi.invoice(m, md, invoiceId));
  const [editing, setEditing] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inv = q.data;
  const write = can('invoices:write');

  async function act(name: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await client.invalidateQueries({ queryKey: ['m', id] });
      if (done) setNotice(done);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function saveEdit(v: EditorValue, send: boolean) {
    const ok = await act('edit', async () => {
      await merchantApi.updateInvoice(id!, mode, invoiceId, { ...customerBody(v.customer), ...sharedPatch(v), ...dueBody(v.due) });
      if (send) await merchantApi.sendInvoice(id!, mode, invoiceId);
    }, send ? t('m.inv.sentNotice') : t('m.inv.savedNotice'));
    if (ok) setEditing(false);
  }

  async function removeDraft() {
    if (await act('delete', () => merchantApi.deleteInvoice(id!, mode, invoiceId))) router.push('/m/invoices');
  }

  async function pdf() {
    if (!inv) return;
    await act('pdf', async () => saveDocument(await merchantApi.invoicePdf(id!, mode, inv.id), `invoice-${inv.number ?? 'draft'}.pdf`));
  }

  if (q.error) return <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />;
  if (!inv) return <RowSkeleton rows={6} />;

  const title = inv.number ? t('m.inv.titleNumber', { number: inv.number }) : t('m.inv.titleDraft');
  const payable = inv.status === 'open' || inv.status === 'partially_paid';

  if (editing) {
    return (
      <PortalPage title={t('m.inv.editTitle')} perm="invoices:write" back={{ href: `/m/invoices/${inv.id}`, label: title }}>
        <InvoiceEditor
          key={inv.updatedAt}
          kind="invoice"
          initial={editorFromInvoice(inv)}
          busy={busy === 'edit'}
          error={error}
          onSubmit={(v, send) => void saveEdit(v, send)}
          onCancel={() => {
            setEditing(false);
            setError(null);
          }}
          submitLabels={[t('m.inv.saveDraft'), t('m.inv.saveSend')]}
        />
      </PortalPage>
    );
  }

  return (
    <PortalPage
      title={title}
      perm="invoices:read"
      back={{ href: '/m/invoices', label: t('m.invoices.title') }}
      badge={
        <span className="inline-flex gap-1">
          <StatusBadge status={inv.status} />
          {inv.overdue && <StatusBadge status="overdue" />}
        </span>
      }
      actions={
        <>
          <Button size="sm" variant="outline" onClick={() => void pdf()} loading={busy === 'pdf'}>
            <Download className="h-4 w-4" aria-hidden />
            {t('m.common.downloadPdf')}
          </Button>
          {write && inv.status === 'draft' && (
            <>
              <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                <Pencil className="h-4 w-4" aria-hidden />
                {t('m.common.edit')}
              </Button>
              <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDialog('delete')}>
                <Trash2 className="h-4 w-4" aria-hidden />
                {t('m.common.delete')}
              </Button>
              <Button size="sm" onClick={() => void act('send', () => merchantApi.sendInvoice(id!, mode, inv.id), t('m.inv.sentNotice'))} loading={busy === 'send'}>
                <Send className="h-4 w-4" aria-hidden />
                {t('m.inv.send')}
              </Button>
            </>
          )}
          {write && payable && (
            <>
              <Button size="sm" variant="outline" onClick={() => void act('remind', () => merchantApi.remindInvoice(id!, mode, inv.id), t('m.inv.remindedNotice'))} loading={busy === 'remind'}>
                <BellRing className="h-4 w-4" aria-hidden />
                {t('m.inv.remind')}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDialog('pay')}>
                <Banknote className="h-4 w-4" aria-hidden />
                {t('m.inv.recordPayment')}
              </Button>
              <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDialog('void')}>
                <Ban className="h-4 w-4" aria-hidden />
                {t('m.inv.void')}
              </Button>
            </>
          )}
        </>
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {error && !dialog && <Notice tone="danger">{error}</Notice>}
      {inv.status === 'void' && <Notice tone="warning" title={t('m.inv.voidTitle')}>{inv.voidReason ? <bdi>{inv.voidReason}</bdi> : t('m.inv.voidNoReason')}</Notice>}

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <div className="min-w-0 space-y-6">
          <Panel title={t('m.inv.lines')}>
            <LinesTable inv={inv} />
          </Panel>
          <Panel title={t('m.inv.payments')}>
            <PaymentsTable inv={inv} onRemove={(pid) => void act('rm-' + pid, () => merchantApi.deleteInvoicePayment(id!, mode, inv.id, pid), t('m.inv.removedNotice'))} busy={busy} canWrite={write} />
          </Panel>
          <Panel title={t('m.inv.timeline')}>
            <Timeline entries={inv.timeline} />
          </Panel>
        </div>
        <div className="space-y-6">
          <Panel title={t('m.inv.summary')}>
            <dl className="space-y-2 text-sm">
              {(
                [
                  ['m.inv.subtotal', inv.subtotal],
                  [null, inv.tax],
                  ['m.inv.total', inv.total],
                  ['m.inv.paidSoFar', inv.amountPaid],
                  ['m.invoices.amountDue', inv.amountDue],
                ] as Array<[MessageKey | null, string]>
              ).map(([label, value], i) => (
                <div key={i} className={i === 2 || i === 4 ? 'flex justify-between gap-2 border-t border-border pt-2 font-semibold' : 'flex justify-between gap-2'}>
                  <dt className={i === 2 || i === 4 ? '' : 'text-muted'}>{label ? t(label) : taxName(inv.taxLabel, t('m.inv.tax'))}</dt>
                  <dd>
                    <Money value={value} asset={inv.asset} strong={i === 2 || i === 4} />
                  </dd>
                </div>
              ))}
              {inv.overpaid && (
                <div className="flex justify-between gap-2 text-warning">
                  <dt>{t('m.inv.overpaid')}</dt>
                  <dd>
                    <Money value={inv.overpaid} asset={inv.asset} />
                  </dd>
                </div>
              )}
            </dl>
          </Panel>
          <Panel title={t('m.inv.billTo')}>
            {inv.customer ? (
              <div className="space-y-1 text-sm">
                <p className="font-medium">
                  <bdi>{inv.customer.name ?? t('m.customers.unnamed')}</bdi>
                </p>
                {inv.customer.email && (
                  <p className="text-muted">
                    <bdi dir="ltr">{inv.customer.email}</bdi>
                  </p>
                )}
                {inv.customer.finfusionAccount && <p className="text-xs text-primary">{t('m.customers.finfusion')}</p>}
                <LinkButton href={`/m/customers?c=${inv.customer.id}`} variant="ghost" className="-ms-3 mt-1">
                  {t('m.payment.openCustomer')}
                </LinkButton>
              </div>
            ) : (
              <p className="text-sm text-muted">—</p>
            )}
          </Panel>
          <Panel title={t('m.common.details')}>
            <DefinitionList
              className="sm:grid-cols-1"
              items={[
                { label: t('m.invoices.dueOn'), value: <DateText iso={inv.dueAt} /> },
                { label: t('m.common.created'), value: <DateText iso={inv.createdAt} time /> },
                { label: t('m.inv.sentAt'), value: <DateText iso={inv.sentAt} time />, hidden: !inv.sentAt },
                { label: t('m.inv.viewedAt'), value: <DateText iso={inv.viewedAt} time />, hidden: !inv.viewedAt },
                { label: t('m.inv.paidAt'), value: <DateText iso={inv.paidAt} time />, hidden: !inv.paidAt },
                { label: t('m.inv.voidedAt'), value: <DateText iso={inv.voidedAt} time />, hidden: !inv.voidedAt },
                { label: t('m.inv.partial'), value: inv.allowPartial ? t('m.common.yes') : t('m.common.no') },
                {
                  label: t('m.inv.reminders'),
                  value: inv.autoReminders ? t('m.inv.remindersOn', { count: inv.remindersSent }) : t('m.inv.remindersOff'),
                },
                { label: t('m.inv.lastReminder'), value: <DateText iso={inv.lastReminderAt} time />, hidden: !inv.lastReminderAt },
                { label: t('m.inv.nextReminder'), value: <DateText iso={inv.nextReminderAt} time />, hidden: !inv.nextReminderAt || !payable },
                { label: t('m.inv.taxId'), value: <Mono>{inv.merchantTaxId}</Mono>, hidden: !inv.merchantTaxId },
              ]}
            />
          </Panel>
          {inv.url && (
            <Panel title={t('m.inv.payLink')}>
              <div className="space-y-2">
                <CopyValue label={t('m.inv.payLink')} value={inv.url} />
                <a href={inv.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                  <ExternalLink className="h-4 w-4" aria-hidden />
                  {t('m.links.openAsCustomer')}
                </a>
              </div>
            </Panel>
          )}
          {(inv.notes || inv.footer) && (
            <Panel title={t('m.inv.notes')}>
              {inv.notes && (
                <p className="whitespace-pre-line text-sm">
                  <bdi>{inv.notes}</bdi>
                </p>
              )}
              {inv.footer && (
                <p className="mt-2 whitespace-pre-line text-xs text-muted">
                  <bdi>{inv.footer}</bdi>
                </p>
              )}
            </Panel>
          )}
        </div>
      </div>

      <RecordPaymentDialog
        open={dialog === 'pay'}
        inv={inv}
        busy={busy === 'pay'}
        error={dialog === 'pay' ? error : null}
        onClose={() => {
          setDialog(null);
          setError(null);
        }}
        onSubmit={async (body) => {
          if (await act('pay', () => merchantApi.recordInvoicePayment(id!, mode, inv.id, body), t('m.inv.recordedNotice'))) setDialog(null);
        }}
      />
      <VoidDialog
        open={dialog === 'void'}
        busy={busy === 'void'}
        error={dialog === 'void' ? error : null}
        onClose={() => {
          setDialog(null);
          setError(null);
        }}
        onSubmit={async (reason) => {
          if (await act('void', () => merchantApi.voidInvoice(id!, mode, inv.id, { reason: reason || undefined }), t('m.inv.voidedNotice'))) setDialog(null);
        }}
      />
      <Modal
        open={dialog === 'delete'}
        title={t('m.inv.deleteTitle')}
        description={t('m.inv.deleteBody')}
        onClose={() => setDialog(null)}
        busy={busy === 'delete'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(null)} disabled={busy === 'delete'}>
              {t('m.common.cancel')}
            </Button>
            <Button
              variant="destructive"
              loading={busy === 'delete'}
              onClick={() => void removeDraft()}
            >
              {t('m.common.delete')}
            </Button>
          </>
        }
      >
        {error && dialog === 'delete' && <Notice tone="danger">{error}</Notice>}
      </Modal>
    </PortalPage>
  );
}

function LinesTable({ inv }: { inv: InvoiceDetail }) {
  const t = useT();
  const columns: Array<Column<InvoiceDetail['items'][number]>> = [
    { key: 'd', header: t('m.inv.description'), cell: (l) => <bdi>{l.description}</bdi> },
    { key: 'q', header: t('m.inv.qty'), cell: (l) => <bdi dir="ltr" className="tabular-nums">{l.quantity}</bdi>, align: 'end' },
    { key: 'u', header: t('m.inv.unit', { asset: inv.asset }), cell: (l) => <bdi dir="ltr" className="tabular-nums">{l.unitAmount}</bdi>, align: 'end', hideBelow: 'sm' },
    { key: 'r', header: t('m.inv.taxPct'), cell: (l) => <bdi dir="ltr" className="tabular-nums">{l.taxRate && l.taxRate !== '0' ? `${l.taxRate}%` : '—'}</bdi>, align: 'end', hideBelow: 'sm' },
    { key: 's', header: t('m.inv.subtotal'), cell: (l) => <Money value={l.subtotal ?? null} asset={inv.asset} />, align: 'end' },
  ];
  return <DataTable caption={t('m.inv.lines')} columns={columns} rows={inv.items} rowKey={(l) => l.id ?? l.description} />;
}

function PaymentsTable({ inv, onRemove, busy, canWrite }: { inv: InvoiceDetail; onRemove: (id: string) => void; busy: string | null; canWrite: boolean }) {
  const t = useT();
  if (inv.payments.length === 0) return <p className="text-sm text-muted">{t('m.inv.noPayments')}</p>;
  const columns: Array<Column<InvoiceDetail['payments'][number]>> = [
    { key: 'a', header: t('m.common.amount'), cell: (p) => <Money value={p.amount} asset={inv.asset} strong /> },
    {
      key: 'k',
      header: t('m.common.method'),
      cell: (p) =>
        p.kind === 'finfusion' ? (
          p.paymentId ? (
            <LinkButton href={`/m/payments/${p.paymentId}`} variant="ghost" className="-ms-3">
              {t('m.inv.viaLink')}
            </LinkButton>
          ) : (
            t('m.inv.viaLink')
          )
        ) : (
          t(`m.inv.method.${p.method ?? 'other'}` as MessageKey)
        ),
    },
    { key: 'r', header: t('m.common.reference'), cell: (p) => (p.reference ? <bdi>{p.reference}</bdi> : p.refunded ? t('m.inv.refundedAmount', { amount: p.refunded, asset: inv.asset }) : '—'), hideBelow: 'md' },
    { key: 'd', header: t('m.common.date'), cell: (p) => <DateText iso={p.paidAt} time /> },
    {
      key: 'x',
      header: '',
      align: 'end',
      cell: (p) =>
        canWrite && p.kind === 'manual' && inv.status !== 'void' ? (
          <Button size="sm" variant="ghost" className="text-danger" onClick={() => onRemove(p.id)} loading={busy === 'rm-' + p.id} aria-label={t('m.inv.removePayment', { amount: p.amount, asset: inv.asset })}>
            <Trash2 className="h-4 w-4" aria-hidden />
          </Button>
        ) : null,
    },
  ];
  return <DataTable caption={t('m.inv.payments')} columns={columns} rows={inv.payments} rowKey={(p) => p.id} />;
}

function Timeline({ entries }: { entries: InvoiceTimelineEntry[] }) {
  const t = useT();
  return (
    <ol className="relative space-y-4 border-s border-border ps-5">
      {entries.map((e) => {
        const d = e.detail;
        const amount = typeof d.amount === 'string' ? d.amount : '';
        const vars = { amount, number: typeof d.number === 'string' ? d.number : '', reason: typeof d.reason === 'string' ? d.reason : '' };
        return (
          <li key={e.id} className="relative">
            <span className="absolute -start-[1.65rem] top-1.5 h-2.5 w-2.5 rounded-full bg-primary ring-4 ring-surface" aria-hidden />
            <p className="text-sm font-medium">{KNOWN_EVENTS.has(e.type) ? t(`m.inv.event.${e.type}` as MessageKey, vars) : e.type.replace(/_/g, ' ')}</p>
            <p className="text-xs text-muted">
              <DateText iso={e.at} time /> · {t(`m.inv.actor.${['user', 'customer', 'system', 'api_key'].includes(e.actor.kind) ? e.actor.kind : 'system'}` as MessageKey)}
              {e.type === 'reminder_sent' && d.automatic === true ? ` · ${t('m.inv.automatic')}` : ''}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

function RecordPaymentDialog({
  open,
  inv,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  inv: InvoiceDetail;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (body: { amount: string; method?: 'cash' | 'bank_transfer' | 'cheque' | 'other'; reference?: string; note?: string; paidAt?: string }) => Promise<void>;
}) {
  const t = useT();
  const [amount, setAmount] = useState(inv.amountDue);
  const [method, setMethod] = useState<(typeof MANUAL_METHODS)[number]>('bank_transfer');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [day, setDay] = useState('');
  const bad = amount !== '' && !AMOUNT.test(amount);
  const tooMuch = !bad && amount !== '' && Number(amount) > Number(inv.amountDue);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  return (
    <Modal
      open={open}
      title={t('m.inv.recordPayment')}
      description={t('m.inv.recordBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button
            loading={busy}
            disabled={amount === '' || bad || tooMuch}
            onClick={() =>
              void onSubmit({
                amount,
                method,
                reference: reference.trim() || undefined,
                note: note.trim() || undefined,
                // Noon UTC of the chosen day, so no time zone moves it to the day before —
                // but never later than now, which the service would refuse as the future.
                paidAt: day && day !== today ? new Date(Math.min(Date.parse(`${day}T12:00:00Z`), Date.now())).toISOString() : undefined,
              })
            }
          >
            {t('m.inv.record')}
          </Button>
        </>
      }
    >
      <Field
        label={t('m.refund.amount', { asset: inv.asset })}
        inputMode="decimal"
        dir="ltr"
        value={amount}
        onChange={(e) => setAmount(e.target.value.trim())}
        error={bad ? t('m.refund.malformed') : tooMuch ? t('m.inv.moreThanDue', { amount: inv.amountDue, asset: inv.asset }) : null}
        hint={t('m.inv.dueNow', { amount: inv.amountDue, asset: inv.asset })}
      />
      <SelectField label={t('m.common.method')} value={method} onChange={(e) => setMethod(e.target.value as (typeof MANUAL_METHODS)[number])} options={MANUAL_METHODS.map((m) => ({ value: m, label: t(`m.inv.method.${m}` as MessageKey) }))} />
      <Field label={t('m.common.reference')} value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} hint={t('m.inv.referenceHint')} />
      <Field label={t('m.inv.receivedOn')} type="date" dir="ltr" max={today} value={day} onChange={(e) => setDay(e.target.value)} hint={t('m.inv.receivedOnHint')} />
      <TextArea label={t('m.inv.note')} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} rows={2} />
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}

function VoidDialog({ open, busy, error, onClose, onSubmit }: { open: boolean; busy: boolean; error: string | null; onClose: () => void; onSubmit: (reason: string) => Promise<void> }) {
  const t = useT();
  const [reason, setReason] = useState('');
  return (
    <Modal
      open={open}
      title={t('m.inv.voidTitleAsk')}
      description={t('m.inv.voidBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button variant="destructive" loading={busy} onClick={() => void onSubmit(reason.trim())}>
            {t('m.inv.void')}
          </Button>
        </>
      }
    >
      <TextArea label={t('m.inv.voidReason')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} rows={2} hint={t('m.inv.voidReasonHint')} />
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
