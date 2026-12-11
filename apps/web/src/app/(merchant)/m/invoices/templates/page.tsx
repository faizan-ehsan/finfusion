'use client';

import { useState } from 'react';
import { FilePlus2, LayoutTemplate, Pencil, Plus, Trash2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useT } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { priceInvoice } from '@/lib/invoice-math';
import { merchantApi, type InvoiceTemplate } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DateText, LinkButton, Modal, Money, Notice, Panel, PortalPage, useErrorText } from '@/components/merchant/ui';
import { InvoiceEditor, blankEditor, editorFromTemplate, templateBody, type EditorValue } from '@/components/merchant/invoice-editor';

/**
 * Screen #18 — invoice templates: the lines, tax, notes and terms a business
 * bills again and again, saved once. "Use" starts a new invoice from one; the
 * invoice can still be changed before it is sent, and a later change to the
 * template does not reach invoices already made from it.
 */
export default function TemplatesPage() {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id, can, merchant } = useM();
  const q = useMQ(['invoice-templates'], (m) => merchantApi.templates(m));
  const [editing, setEditing] = useState<InvoiceTemplate | 'new' | null>(null);
  const [deleting, setDeleting] = useState<InvoiceTemplate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const write = can('invoices:write');

  async function save(v: EditorValue) {
    setBusy(true);
    setError(null);
    try {
      if (editing === 'new') await merchantApi.createTemplate(id!, templateBody(v));
      else if (editing) await merchantApi.updateTemplate(id!, editing.id, templateBody(v));
      await client.invalidateQueries({ queryKey: ['m', id] });
      setNotice(t('m.tpl.saved', { name: v.name.trim() }));
      setEditing(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    setError(null);
    try {
      await merchantApi.deleteTemplate(id!, deleting.id);
      await client.invalidateQueries({ queryKey: ['m', id] });
      setNotice(t('m.tpl.deleted', { name: deleting.name }));
      setDeleting(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (editing && merchant) {
    const initial = editing === 'new' ? { ...blankEditor(merchant.defaultAsset, merchant.vatNumber ?? ''), due: { kind: 'days' as const, days: '14' } } : editorFromTemplate(editing, false);
    return (
      <PortalPage title={editing === 'new' ? t('m.tpl.new') : t('m.tpl.edit', { name: editing.name })} perm="invoices:write" back={{ href: '/m/invoices/templates', label: t('m.nav.templates') }}>
        <InvoiceEditor
          key={editing === 'new' ? 'new' : editing.id}
          kind="template"
          initial={initial}
          busy={busy}
          error={error}
          onSubmit={(v) => void save(v)}
          onCancel={() => {
            setEditing(null);
            setError(null);
          }}
          submitLabels={[t('m.tpl.save')]}
        />
      </PortalPage>
    );
  }

  return (
    <PortalPage
      title={t('m.nav.templates')}
      description={t('m.tpl.subtitle')}
      perm="invoices:read"
      back={{ href: '/m/invoices', label: t('m.invoices.title') }}
      actions={
        write && (
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.tpl.new')}
          </Button>
        )
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <RowSkeleton rows={3} />
      ) : q.data.data.length === 0 ? (
        <EmptyState
          icon={LayoutTemplate}
          title={t('m.tpl.none')}
          body={t('m.tpl.noneBody')}
          action={
            write ? (
              <Button onClick={() => setEditing('new')}>
                <Plus className="h-4 w-4" aria-hidden />
                {t('m.tpl.new')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {q.data.data.map((tpl) => {
            const p = priceInvoice(
              tpl.items.map((i) => ({ description: i.description, quantity: i.quantity, unitAmount: i.unitAmount, taxRate: i.taxRate && i.taxRate !== '0' ? i.taxRate : '' })),
              tpl.asset,
            );
            return (
              <Panel key={tpl.id} title={tpl.name} description={t('m.tpl.lineCount', { count: tpl.items.length })}>
                <dl className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <dt className="text-xs text-muted">{t('m.inv.total')}</dt>
                    <dd>{p.valid ? <Money value={p.total} asset={tpl.asset} strong /> : '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted">{t('m.inv.dueDays')}</dt>
                    <dd>{tpl.dueInDays === null ? t('m.tpl.dueDefault') : t('m.tpl.dueIn', { count: tpl.dueInDays })}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted">{t('m.inv.partial')}</dt>
                    <dd>{tpl.allowPartial ? t('m.common.yes') : t('m.common.no')}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted">{t('m.tpl.updated')}</dt>
                    <dd>
                      <DateText iso={tpl.updatedAt} />
                    </dd>
                  </div>
                </dl>
                <ul className="mt-3 space-y-1 text-sm text-muted">
                  {tpl.items.slice(0, 3).map((i, n) => (
                    <li key={n} className="line-clamp-1">
                      <bdi>{i.description}</bdi>
                    </li>
                  ))}
                  {tpl.items.length > 3 && <li>{t('m.tpl.more', { count: tpl.items.length - 3 })}</li>}
                </ul>
                {write && (
                  <div className="mt-4 flex flex-wrap gap-2">
                    <LinkButton href={`/m/invoices/new?template=${tpl.id}`}>
                      <FilePlus2 className="h-4 w-4" aria-hidden />
                      {t('m.tpl.use')}
                    </LinkButton>
                    <Button size="sm" variant="outline" onClick={() => setEditing(tpl)}>
                      <Pencil className="h-4 w-4" aria-hidden />
                      {t('m.common.edit')}
                    </Button>
                    <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDeleting(tpl)} aria-label={t('m.tpl.deleteAria', { name: tpl.name })}>
                      <Trash2 className="h-4 w-4" aria-hidden />
                      {t('m.common.delete')}
                    </Button>
                  </div>
                )}
              </Panel>
            );
          })}
        </div>
      )}
      <Modal
        open={deleting !== null}
        title={t('m.tpl.deleteTitle', { name: deleting?.name ?? '' })}
        description={t('m.tpl.deleteBody')}
        onClose={() => {
          setDeleting(null);
          setError(null);
        }}
        busy={busy}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button variant="destructive" loading={busy} onClick={() => void remove()}>
              {t('m.common.delete')}
            </Button>
          </>
        }
      >
        {error && deleting && <Notice tone="danger">{error}</Notice>}
      </Modal>
    </PortalPage>
  );
}
