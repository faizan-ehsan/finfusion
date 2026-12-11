'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { Plus, Trash2, UserRound } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM, useMQ } from '@/lib/use-merchant';
import { FIAT_CURRENCIES, priceInvoice, type DraftLine } from '@/lib/invoice-math';
import { merchantApi, type Invoice, type InvoiceTemplate } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Money, Notice, Panel, SelectField, Switch, TextArea } from '@/components/merchant/ui';

/**
 * The invoice editor (screen #16, and a draft's edit on #17) and the template
 * editor (#18) — one component, because a template is an invoice without a
 * customer or a date.
 *
 * Lines price themselves as they are typed, with the service's own arithmetic
 * (`lib/invoice-math.ts`): what the total says here is what the PDF will say.
 * A line that the service would refuse says why, beside it, before anything is
 * sent.
 */

export type CustomerChoice =
  | { kind: 'existing'; id: string; label: string }
  | { kind: 'email'; email: string; name: string }
  | { kind: 'tag'; tag: string };

export interface EditorValue {
  name: string;
  customer: CustomerChoice;
  asset: string;
  items: DraftLine[];
  due: { kind: 'date'; date: string } | { kind: 'days'; days: string };
  taxLabel: string;
  merchantTaxId: string;
  notes: string;
  footer: string;
  allowPartial: boolean;
  autoReminders: boolean;
}

export const blankLine = (): DraftLine => ({ description: '', quantity: '1', unitAmount: '', taxRate: '' });

export function blankEditor(asset: string, merchantTaxId = ''): EditorValue {
  return {
    name: '',
    customer: { kind: 'email', email: '', name: '' },
    asset,
    items: [blankLine()],
    due: { kind: 'days', days: '14' },
    taxLabel: '',
    merchantTaxId,
    notes: '',
    footer: '',
    allowPartial: false,
    autoReminders: true,
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TAG = /^@?[a-z0-9_.]{3,30}$/i;

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Why the form cannot be sent yet, as a message key — or null. */
function blocker(v: EditorValue, kind: 'invoice' | 'template', valid: boolean): MessageKey | null {
  if (kind === 'template' && v.name.trim() === '') return 'm.inv.needName';
  if (kind === 'invoice') {
    const c = v.customer;
    if (c.kind === 'existing' && !c.id) return 'm.inv.needCustomer';
    if (c.kind === 'email' && !EMAIL.test(c.email.trim())) return 'm.inv.needEmail';
    if (c.kind === 'tag' && !TAG.test(c.tag.trim())) return 'm.inv.needTag';
  }
  if (!valid) return 'm.inv.fixLines';
  if (v.due.kind === 'date' && (v.due.date === '' || v.due.date <= todayUtc())) return 'm.inv.needDue';
  if (v.due.kind === 'days' && !(kind === 'template' && v.due.days === '') && !/^(0|[1-9]\d{0,2})$/.test(v.due.days)) return 'm.inv.badDays';
  if (v.due.kind === 'days' && Number(v.due.days) > 365) return 'm.inv.badDays';
  return null;
}

/** The service's body for a line: quantity and tax only when they say something. */
export function linesBody(items: DraftLine[]) {
  return items.map((l) => ({
    description: l.description.trim(),
    quantity: l.quantity.trim() || undefined,
    unitAmount: l.unitAmount.trim(),
    taxRate: l.taxRate.trim() || undefined,
  }));
}

/** The customer part of an invoice body. */
export function customerBody(c: CustomerChoice): { customerId?: string; customer?: { email?: string; name?: string; tag?: string } } {
  if (c.kind === 'existing') return { customerId: c.id };
  if (c.kind === 'tag') return { customer: { tag: c.tag.trim().startsWith('@') ? c.tag.trim() : `@${c.tag.trim()}` } };
  return { customer: { email: c.email.trim(), name: c.name.trim() || undefined } };
}

/** The due-date part of an invoice body. */
export function dueBody(d: EditorValue['due']): { dueDate?: string; dueInDays?: number } {
  return d.kind === 'date' ? { dueDate: d.date } : { dueInDays: Number(d.days) };
}

/** The fields an invoice and a template share, as the service takes them. */
export function sharedBody(v: EditorValue) {
  return {
    asset: v.asset,
    items: linesBody(v.items),
    taxLabel: v.taxLabel.trim() || undefined,
    merchantTaxId: v.merchantTaxId.trim() || undefined,
    notes: v.notes.trim() || undefined,
    footer: v.footer.trim() || undefined,
    allowPartial: v.allowPartial,
    autoReminders: v.autoReminders,
  };
}

/** The same fields for an edit, where an emptied text field is cleared (`null`) rather than left as it was. */
export function sharedPatch(v: EditorValue) {
  return {
    asset: v.asset,
    items: linesBody(v.items),
    taxLabel: v.taxLabel.trim() || null,
    merchantTaxId: v.merchantTaxId.trim() || null,
    notes: v.notes.trim() || null,
    footer: v.footer.trim() || null,
    allowPartial: v.allowPartial,
    autoReminders: v.autoReminders,
  };
}

/** A template's body: its name, the shared fields, and a due period that may be left unset. */
export function templateBody(v: EditorValue) {
  return {
    name: v.name.trim(),
    ...sharedPatch(v),
    dueInDays: v.due.kind === 'days' && v.due.days !== '' ? Number(v.due.days) : null,
  };
}

/** A draft invoice, back into the editor. */
export function editorFromInvoice(inv: Invoice): EditorValue {
  const label = inv.customer ? [inv.customer.name, inv.customer.email].filter(Boolean).join(' · ') : '';
  return {
    name: '',
    customer: inv.customer ? { kind: 'existing', id: inv.customer.id, label } : { kind: 'email', email: '', name: '' },
    asset: inv.asset,
    items: inv.items.map((i) => ({ description: i.description, quantity: i.quantity, unitAmount: i.unitAmount, taxRate: i.taxRate && i.taxRate !== '0' ? i.taxRate : '' })),
    // The service keeps the due date as the end of a UTC day.
    due: inv.dueAt ? { kind: 'date', date: inv.dueAt.slice(0, 10) } : { kind: 'days', days: '14' },
    // An unlabelled tax comes back as "Tax"; editing should not save that word as a label.
    taxLabel: inv.taxLabel && inv.taxLabel !== 'Tax' ? inv.taxLabel : '',
    merchantTaxId: inv.merchantTaxId ?? '',
    notes: inv.notes ?? '',
    footer: inv.footer ?? '',
    allowPartial: inv.allowPartial,
    autoReminders: inv.autoReminders,
  };
}

/** A template, into the editor — as a template, or as the start of a new invoice. */
export function editorFromTemplate(tpl: InvoiceTemplate, forInvoice: boolean): EditorValue {
  return {
    name: forInvoice ? '' : tpl.name,
    customer: { kind: 'email', email: '', name: '' },
    asset: tpl.asset,
    items: tpl.items.length > 0 ? tpl.items.map((i) => ({ description: i.description, quantity: i.quantity, unitAmount: i.unitAmount, taxRate: i.taxRate && i.taxRate !== '0' ? i.taxRate : '' })) : [blankLine()],
    due: { kind: 'days', days: tpl.dueInDays === null ? (forInvoice ? '14' : '') : String(tpl.dueInDays) },
    taxLabel: tpl.taxLabel ?? '',
    merchantTaxId: tpl.merchantTaxId ?? '',
    notes: tpl.notes ?? '',
    footer: tpl.footer ?? '',
    allowPartial: tpl.allowPartial,
    autoReminders: tpl.autoReminders,
  };
}

export function InvoiceEditor({
  kind,
  initial,
  busy,
  error,
  onSubmit,
  onCancel,
  submitLabels,
}: {
  kind: 'invoice' | 'template';
  initial: EditorValue;
  busy: boolean;
  error: string | null;
  onSubmit: (v: EditorValue, send: boolean) => void;
  onCancel?: () => void;
  /** For an invoice: [save as draft, save and send]. For a template: [save]. */
  submitLabels: [string, string?];
}) {
  const t = useT();
  const { mode } = useM();
  // `initial` seeds the form once; to load different values, remount it with a `key`.
  const [v, setV] = useState<EditorValue>(initial);
  const [touched, setTouched] = useState(false);

  const priced = useMemo(() => priceInvoice(v.items, v.asset), [v.items, v.asset]);
  const why = blocker(v, kind, priced.valid);
  const set = <K extends keyof EditorValue>(k: K, val: EditorValue[K]) => setV((p) => ({ ...p, [k]: val }));
  const setLine = (i: number, patch: Partial<DraftLine>) => set('items', v.items.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const lineError = (p: (typeof priced.lines)[number]['problem']): string | null =>
    !touched || !p ? null : t(`m.inv.lineProblem.${p}` as MessageKey, { places: priced.scale });

  function submit(send: boolean) {
    setTouched(true);
    if (why) return;
    onSubmit(v, send);
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
      className="grid gap-6 xl:grid-cols-[1fr_20rem]"
      noValidate
    >
      <div className="min-w-0 space-y-6">
        {kind === 'template' ? (
          <Panel>
            <Field label={t('m.inv.templateName')} value={v.name} onChange={(e) => set('name', e.target.value)} maxLength={80} required hint={t('m.inv.templateNameHint')} />
          </Panel>
        ) : (
          <CustomerPicker value={v.customer} onChange={(c) => set('customer', c)} />
        )}

        <Panel title={t('m.inv.lines')} description={t('m.inv.linesBody')}>
          <div className="mb-4 max-w-xs">
            <SelectField label={t('m.common.currency')} value={v.asset} onChange={(e) => set('asset', e.target.value)} options={FIAT_CURRENCIES.map((c) => ({ value: c, label: c }))} />
          </div>
          <ol className="space-y-3">
            {v.items.map((line, i) => {
              const p = priced.lines[i];
              const err = lineError(p.problem);
              return (
                <li key={i} className="rounded-xl border border-border p-3">
                  <div className="grid gap-3 sm:grid-cols-[1fr_5.5rem_8rem_5.5rem_auto] sm:items-end">
                    <Field
                      label={t('m.inv.description')}
                      aria-label={t('m.inv.lineDescription', { n: i + 1 })}
                      value={line.description}
                      onChange={(e) => setLine(i, { description: e.target.value })}
                      maxLength={200}
                    />
                    <Field label={t('m.inv.qty')} aria-label={t('m.inv.lineQty', { n: i + 1 })} inputMode="decimal" dir="ltr" value={line.quantity} onChange={(e) => setLine(i, { quantity: e.target.value.trim() })} />
                    <Field
                      label={t('m.inv.unit', { asset: v.asset })}
                      aria-label={t('m.inv.lineUnit', { n: i + 1, asset: v.asset })}
                      inputMode="decimal"
                      dir="ltr"
                      value={line.unitAmount}
                      onChange={(e) => setLine(i, { unitAmount: e.target.value.trim() })}
                    />
                    <Field label={t('m.inv.taxPct')} aria-label={t('m.inv.lineTax', { n: i + 1 })} inputMode="decimal" dir="ltr" value={line.taxRate} onChange={(e) => setLine(i, { taxRate: e.target.value.trim() })} placeholder="0" />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="text-muted hover:text-danger"
                      disabled={v.items.length === 1}
                      onClick={() => set('items', v.items.filter((_, j) => j !== i))}
                      aria-label={t('m.inv.removeLine', { n: i + 1 })}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </Button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className={cn(err ? 'text-danger' : 'text-muted')} role={err ? 'alert' : undefined}>
                      {err ?? (p.problem === null && p.tax !== formatZero(priced.scale) ? t('m.inv.lineTaxIs', { tax: p.tax, asset: v.asset }) : '')}
                    </span>
                    <span className="text-sm">
                      {p.problem === null ? <Money value={p.subtotal} asset={v.asset} strong /> : <span className="text-muted">—</span>}
                    </span>
                  </div>
                </li>
              );
            })}
          </ol>
          <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => set('items', [...v.items, blankLine()])} disabled={v.items.length >= 100}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.inv.addLine')}
          </Button>
        </Panel>

        <Panel title={t('m.inv.terms')}>
          <div className="space-y-4">
            {kind === 'invoice' ? (
              <fieldset>
                <legend className="mb-2 text-sm font-medium">{t('m.inv.due')}</legend>
                <div className="flex flex-wrap gap-2">
                  {(['days', 'date'] as const).map((k) => (
                    <label key={k} className={cn('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm', v.due.kind === k ? 'border-primary bg-primary/5' : 'border-border')}>
                      <input
                        type="radio"
                        name="due-kind"
                        className="accent-[var(--color-primary)]"
                        checked={v.due.kind === k}
                        onChange={() => set('due', k === 'days' ? { kind: 'days', days: '14' } : { kind: 'date', date: '' })}
                      />
                      {t(`m.inv.due.${k}` as MessageKey)}
                    </label>
                  ))}
                </div>
                <div className="mt-3 max-w-xs">
                  {v.due.kind === 'days' ? (
                    <Field label={t('m.inv.dueDays')} inputMode="numeric" dir="ltr" value={v.due.days} onChange={(e) => set('due', { kind: 'days', days: e.target.value.trim() })} hint={mode === 'test' ? t('m.inv.dueDaysTest') : undefined} />
                  ) : (
                    <Field label={t('m.inv.dueDate')} type="date" dir="ltr" min={todayUtc()} value={v.due.date} onChange={(e) => set('due', { kind: 'date', date: e.target.value })} />
                  )}
                </div>
              </fieldset>
            ) : (
              <div className="max-w-xs">
                <Field
                  label={t('m.inv.dueDays')}
                  inputMode="numeric"
                  dir="ltr"
                  value={v.due.kind === 'days' ? v.due.days : ''}
                  onChange={(e) => set('due', { kind: 'days', days: e.target.value.trim() })}
                  hint={t('m.inv.dueDaysTemplate')}
                />
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('m.inv.taxLabel')} value={v.taxLabel} onChange={(e) => set('taxLabel', e.target.value)} maxLength={30} placeholder="GST" hint={t('m.inv.taxLabelHint')} />
              <Field label={t('m.inv.taxId')} value={v.merchantTaxId} onChange={(e) => set('merchantTaxId', e.target.value)} maxLength={40} dir="ltr" hint={t('m.inv.taxIdHint')} />
            </div>
            <TextArea label={t('m.inv.notes')} value={v.notes} onChange={(e) => set('notes', e.target.value)} maxLength={2000} rows={3} hint={t('m.inv.notesHint')} />
            <TextArea label={t('m.inv.footer')} value={v.footer} onChange={(e) => set('footer', e.target.value)} maxLength={500} rows={2} hint={t('m.inv.footerHint')} />
            <Switch checked={v.allowPartial} onChange={(x) => set('allowPartial', x)} label={t('m.inv.allowPartial')} description={t('m.inv.allowPartialHint')} />
            <Switch checked={v.autoReminders} onChange={(x) => set('autoReminders', x)} label={t('m.inv.autoReminders')} description={t('m.inv.autoRemindersHint')} />
          </div>
        </Panel>
      </div>

      <aside className="space-y-4 xl:sticky xl:top-24 xl:self-start">
        <Panel title={t('m.inv.summary')}>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-2">
              <dt className="text-muted">{t('m.inv.subtotal')}</dt>
              <dd>
                <Money value={priced.subtotal} asset={v.asset} />
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted">{v.taxLabel.trim() || t('m.inv.tax')}</dt>
              <dd>
                <Money value={priced.tax} asset={v.asset} />
              </dd>
            </div>
            <div className="flex justify-between gap-2 border-t border-border pt-2 text-base">
              <dt className="font-semibold">{t('m.inv.total')}</dt>
              <dd>
                <Money value={priced.total} asset={v.asset} strong />
              </dd>
            </div>
          </dl>
        </Panel>
        {touched && why && <Notice tone="warning">{t(why)}</Notice>}
        {error && <Notice tone="danger">{error}</Notice>}
        {kind === 'invoice' && mode === 'live' && <p className="text-xs text-muted">{t('m.inv.liveSendHint')}</p>}
        {kind === 'invoice' && mode === 'test' && <p className="text-xs text-muted">{t('m.inv.testSendHint')}</p>}
        <div className="flex flex-col gap-2">
          {submitLabels[1] && (
            <Button type="button" onClick={() => submit(true)} loading={busy}>
              {submitLabels[1]}
            </Button>
          )}
          <Button type="submit" variant={submitLabels[1] ? 'outline' : 'primary'} loading={busy && !submitLabels[1]} disabled={busy}>
            {submitLabels[0]}
          </Button>
          {onCancel && (
            <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
          )}
        </div>
      </aside>
    </form>
  );
}

function formatZero(scale: number): string {
  return scale === 0 ? '0' : `0.${'0'.repeat(scale)}`;
}

/**
 * Who it is for: a saved customer, someone new by email, or a FinFusion user by
 * @tag. Shared with "New subscription" (#20), which asks the same question.
 */
export function CustomerPicker({ value, onChange, title, description, bare = false }: { value: CustomerChoice; onChange: (c: CustomerChoice) => void; title?: string; description?: string; bare?: boolean }) {
  const t = useT();
  const id = useId();
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);
  const found = useMQ(['customers', 'pick', debounced], (m, md) => merchantApi.customers(m, md, { limit: 8, search: debounced || undefined }), {
    enabled: value.kind === 'existing',
  });

  const body = (
    <>
      <div className="mb-4 flex flex-wrap gap-2" role="radiogroup" aria-label={title ?? t('m.inv.billTo')}>
        {(['existing', 'email', 'tag'] as const).map((k) => (
          <label key={k} className={cn('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm', value.kind === k ? 'border-primary bg-primary/5' : 'border-border')}>
            <input
              type="radio"
              name={`${id}-who`}
              className="accent-[var(--color-primary)]"
              checked={value.kind === k}
              onChange={() => onChange(k === 'existing' ? { kind: 'existing', id: '', label: '' } : k === 'email' ? { kind: 'email', email: '', name: '' } : { kind: 'tag', tag: '' })}
            />
            {t(`m.inv.who.${k}` as MessageKey)}
          </label>
        ))}
      </div>
      {value.kind === 'existing' && (
        <div className="space-y-3">
          {value.id && (
            <p className="flex items-center gap-2 rounded-lg bg-primary/5 px-3 py-2 text-sm">
              <UserRound className="h-4 w-4 text-primary" aria-hidden />
              <span className="font-medium">{t('m.inv.chosen')}</span> <bdi>{value.label}</bdi>
            </p>
          )}
          <Field label={t('m.common.search')} type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('m.customers.searchHint')} />
          <ul className="max-h-60 divide-y divide-border overflow-y-auto rounded-lg border border-border" aria-label={t('m.inv.results')}>
            {(found.data?.data ?? []).map((c) => {
              const label = [c.name, c.email ?? c.phone].filter(Boolean).join(' · ') || t('m.customers.unnamed');
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => onChange({ kind: 'existing', id: c.id, label })}
                    aria-pressed={value.id === c.id}
                    className={cn('flex w-full items-center justify-between gap-2 px-3 py-2 text-start text-sm hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary', value.id === c.id && 'bg-primary/5')}
                  >
                    <bdi>{label}</bdi>
                    {c.finfusionAccount && <span className="text-xs text-primary">{t('m.customers.finfusion')}</span>}
                  </button>
                </li>
              );
            })}
            {found.data && found.data.data.length === 0 && <li className="px-3 py-3 text-sm text-muted">{t('m.customers.none')}</li>}
          </ul>
        </div>
      )}
      {value.kind === 'email' && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('m.common.email')} type="email" dir="ltr" value={value.email} onChange={(e) => onChange({ ...value, email: e.target.value })} autoComplete="off" hint={t('m.inv.emailHint')} />
          <Field label={t('m.common.name')} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} hint={t('m.common.optional')} />
        </div>
      )}
      {value.kind === 'tag' && (
        <div className="max-w-sm">
          <Field label={t('m.inv.tag')} dir="ltr" value={value.tag} onChange={(e) => onChange({ kind: 'tag', tag: e.target.value.trim() })} placeholder="@ayesha" hint={t('m.inv.tagHint')} />
        </div>
      )}
    </>
  );
  if (bare) return body;
  return (
    <Panel title={title ?? t('m.inv.billTo')} description={description ?? t('m.inv.billToBody')}>
      {body}
    </Panel>
  );
}

/** Whether a customer choice is complete enough to send. */
export function customerReady(c: CustomerChoice): boolean {
  if (c.kind === 'existing') return Boolean(c.id);
  if (c.kind === 'email') return EMAIL.test(c.email.trim());
  return TAG.test(c.tag.trim());
}
