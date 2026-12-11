'use client';

import { Suspense, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { useT } from '@/lib/i18n';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi } from '@/lib/merchant-api';
import { RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, PortalPage, SelectField, useErrorText } from '@/components/merchant/ui';
import { InvoiceEditor, blankEditor, customerBody, dueBody, editorFromTemplate, sharedBody, type EditorValue } from '@/components/merchant/invoice-editor';

/**
 * Screen #16 — a new invoice: who it is for, its lines with tax, when it is
 * due, and either saved as a draft or sent at once. `?template=<id>` starts it
 * from a template (#18), and the invoice remembers which.
 */
export default function NewInvoicePage() {
  return (
    <Suspense fallback={<RowSkeleton rows={6} />}>
      <NewInvoice />
    </Suspense>
  );
}

function NewInvoice() {
  const t = useT();
  const router = useRouter();
  const client = useQueryClient();
  const errorText = useErrorText();
  const params = useSearchParams();
  const { id, mode, merchant } = useM();
  const templateId = params.get('template') ?? '';
  const templates = useMQ(['invoice-templates'], (m) => merchantApi.templates(m));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const template = templates.data?.data.find((x) => x.id === templateId) ?? null;
  const initial = useMemo<EditorValue | null>(() => {
    if (!merchant) return null;
    if (templateId && !templates.data) return null;
    return template ? editorFromTemplate(template, true) : blankEditor(merchant.defaultAsset, merchant.vatNumber ?? '');
  }, [merchant, template, templateId, templates.data]);

  async function save(v: EditorValue, send: boolean) {
    setBusy(true);
    setError(null);
    try {
      const inv = await merchantApi.createInvoice(id!, mode, {
        ...customerBody(v.customer),
        ...sharedBody(v),
        ...dueBody(v.due),
        templateId: template?.id,
        send,
      });
      await client.invalidateQueries({ queryKey: ['m', id] });
      router.push(`/m/invoices/${inv.id}`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <PortalPage title={t('m.home.newInvoice')} description={t('m.inv.newBody')} perm="invoices:write" back={{ href: '/m/invoices', label: t('m.invoices.title') }}>
      {templates.error ? <ApiErrorNotice error={templates.error} onRetry={() => void templates.refetch()} /> : null}
      {(templates.data?.data.length ?? 0) > 0 && (
        <div className="max-w-sm">
          <SelectField
            label={t('m.inv.startFrom')}
            value={templateId}
            onChange={(e) => router.replace(e.target.value ? `/m/invoices/new?template=${e.target.value}` : '/m/invoices/new')}
            options={[{ value: '', label: t('m.inv.blank') }, ...(templates.data?.data ?? []).map((x) => ({ value: x.id, label: x.name }))]}
          />
        </div>
      )}
      {!initial ? (
        <RowSkeleton rows={6} />
      ) : (
        <InvoiceEditor key={template?.id ?? 'blank'} kind="invoice" initial={initial} busy={busy} error={error} onSubmit={(v, send) => void save(v, send)} onCancel={() => router.push('/m/invoices')} submitLabels={[t('m.inv.saveDraft'), t('m.inv.saveSend')]} />
      )}
    </PortalPage>
  );
}
