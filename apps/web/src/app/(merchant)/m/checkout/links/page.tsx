'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Download, ExternalLink, Link2, Plus, QrCode } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type Method, type PaymentLink } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { QrDisplay } from '@/components/pay/qr-display';
import {
  ApiErrorNotice,
  CheckboxGroup,
  CopyValue,
  DataTable,
  DateText,
  DefinitionList,
  LoadMore,
  Modal,
  Money,
  Notice,
  PortalPage,
  StatusBadge,
  Switch,
  TextArea,
  usePaged,
  useErrorText,
  type Column,
} from '@/components/merchant/ui';

/**
 * Screen #12 — payment links and static QR codes: a link to send by chat or
 * email (a fixed price, or the customer chooses within a range), or a QR code
 * for the counter that the customer scans and types the amount into. Create,
 * list, share (copy, QR, download), and switch off — a link is never deleted,
 * because the payments made through it still point at it.
 *
 * A link opens in a dialog addressed by `?l=<id>`, like an order.
 */

const AMOUNT = /^\d{1,9}(\.\d{1,2})?$/;

/** What a link is now, which its `active` flag alone does not say. */
function linkState(l: PaymentLink): 'active' | 'inactive' | 'expired' | 'used_up' {
  if (!l.active) return 'inactive';
  if (l.expiresAt && Date.parse(l.expiresAt) < Date.now()) return 'expired';
  if (l.maxUses !== null && l.uses >= l.maxUses) return 'used_up';
  return 'active';
}

function Price({ link: l }: { link: PaymentLink }) {
  const t = useT();
  if (l.amount) return <Money value={l.amount} asset={l.asset} strong />;
  if (l.minAmount || l.maxAmount) return <span>{t('m.buttons.range', { min: l.minAmount ?? '—', max: l.maxAmount ?? '—', asset: l.asset })}</span>;
  return <span className="text-muted">{t('m.links.anyAmount', { asset: l.asset })}</span>;
}

export default function LinksPage() {
  return (
    <Suspense fallback={<RowSkeleton rows={5} />}>
      <Links />
    </Suspense>
  );
}

function Links() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const { id, mode, can, merchant } = useM();
  const [creating, setCreating] = useState(false);
  const list = usePaged<PaymentLink>((cursor) => merchantApi.links(id!, mode, { limit: 25, cursor }), [id, mode]);
  const open = params.get('l');
  if (!merchant) return null;

  const columns: Array<Column<PaymentLink>> = [
    {
      key: 'title',
      header: t('m.links.titleCol'),
      cell: (l) => (
        <span className="inline-flex items-center gap-2">
          {l.kind === 'static_qr' ? <QrCode className="h-4 w-4 shrink-0 text-muted" aria-hidden /> : <Link2 className="h-4 w-4 shrink-0 text-muted" aria-hidden />}
          <bdi className="line-clamp-1">{l.title ?? t('m.links.untitled')}</bdi>
        </span>
      ),
    },
    { key: 'kind', header: t('m.links.kind'), cell: (l) => t(`m.links.kind.${l.kind}` as MessageKey), hideBelow: 'md' },
    { key: 'price', header: t('m.common.amount'), cell: (l) => <Price link={l} /> },
    { key: 'uses', header: t('m.links.uses'), cell: (l) => <bdi dir="ltr" className="tabular-nums">{l.maxUses === null ? l.uses : `${l.uses} / ${l.maxUses}`}</bdi>, hideBelow: 'sm' },
    { key: 'status', header: t('m.common.status'), cell: (l) => <StatusBadge status={linkState(l)} /> },
    { key: 'date', header: t('m.common.created'), cell: (l) => <DateText iso={l.createdAt} />, align: 'end', hideBelow: 'lg' },
  ];

  return (
    <PortalPage
      title={t('m.links.title')}
      description={t('m.links.subtitle')}
      perm="merchant:read"
      actions={
        can('checkout:manage') && (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.links.new')}
          </Button>
        )
      }
    >
      <DataTable
        caption={t('m.links.title')}
        columns={columns}
        rows={list.rows}
        rowKey={(l) => l.id}
        href={(l) => `/m/checkout/links?l=${l.id}`}
        loading={list.loading}
        error={list.error}
        onRetry={() => void list.reload()}
        empty={<EmptyState icon={Link2} title={t('m.links.none')} body={t('m.links.noneBody')} />}
      />
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
      <CreateLink
        open={creating}
        asset={merchant.defaultAsset}
        onClose={() => setCreating(false)}
        onCreated={(l) => {
          setCreating(false);
          void list.reload();
          router.push(`/m/checkout/links?l=${l.id}`);
        }}
      />
      <LinkDialog linkId={open} onClose={() => router.push('/m/checkout/links')} onChanged={() => void list.reload()} />
    </PortalPage>
  );
}

/** Saves the QR code as an SVG file — sharp at any print size, for a counter stand or a flyer. */
function saveQr(holder: HTMLElement | null, name: string) {
  const svg = holder?.querySelector('svg');
  if (!svg) return;
  const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'payment-link'}-qr.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function LinkDialog({ linkId, onClose, onChanged }: { linkId: string | null; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode, can } = useM();
  const q = useMQ(['link', linkId], (m, md) => merchantApi.link(m, md, linkId!), { enabled: Boolean(linkId) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qrRef = useRef<HTMLDivElement>(null);
  const l = q.data;

  useEffect(() => setError(null), [linkId]);

  async function toggle(active: boolean) {
    if (!l) return;
    setBusy(true);
    setError(null);
    try {
      await merchantApi.updateLink(id!, mode, l.id, { active });
      await q.refetch();
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const title = l ? (l.title ?? t('m.links.untitled')) : t('m.links.title');
  return (
    <Modal open={Boolean(linkId)} title={title} description={l ? t(`m.links.kind.${l.kind}` as MessageKey) : undefined} onClose={onClose} busy={busy} wide>
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !l ? (
        <RowSkeleton rows={3} />
      ) : (
        <>
          <div className="grid gap-5 sm:grid-cols-[auto_1fr]">
            <div className="flex flex-col items-center gap-2">
              <div ref={qrRef}>
                <QrDisplay value={l.url} size={176} label={t('m.links.qrLabel', { title })} />
              </div>
              <Button size="sm" variant="ghost" onClick={() => saveQr(qrRef.current, title)}>
                <Download className="h-4 w-4" aria-hidden />
                {t('m.links.saveQr')}
              </Button>
            </div>
            <div className="min-w-0 space-y-3">
              <CopyValue label={t('m.checkout.link')} value={l.url} />
              <a href={l.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                <ExternalLink className="h-4 w-4" aria-hidden />
                {t('m.links.openAsCustomer')}
              </a>
              <DefinitionList
                items={[
                  { label: t('m.common.amount'), value: <Price link={l} /> },
                  { label: t('m.common.status'), value: <StatusBadge status={linkState(l)} /> },
                  { label: t('m.links.uses'), value: l.maxUses === null ? t('m.links.usesNoLimit', { count: l.uses }) : t('m.links.usesOf', { count: l.uses, max: l.maxUses }) },
                  { label: t('m.links.expires'), value: l.expiresAt ? <DateText iso={l.expiresAt} time /> : t('m.links.never') },
                  { label: t('m.common.method'), value: l.allowedMethods.map((x) => t(`m.method.${x}` as MessageKey)).join(t('m.common.sep')) },
                  { label: t('m.common.description'), value: l.description ? <bdi>{l.description}</bdi> : '—', hidden: !l.description },
                ]}
              />
            </div>
          </div>
          {l.kind === 'static_qr' && <Notice>{t('m.links.staticHint')}</Notice>}
          {can('checkout:manage') && <Switch checked={l.active} onChange={(v) => void toggle(v)} disabled={busy} label={t('m.links.activeLabel')} description={t('m.links.activeHint')} />}
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}

function CreateLink({ open, asset, onClose, onCreated }: { open: boolean; asset: string; onClose: () => void; onCreated: (l: PaymentLink) => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const settings = useMQ(['checkout-settings'], (m) => merchantApi.settings(m), { enabled: open });
  const [kind, setKind] = useState<'link' | 'static_qr'>('link');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [pricing, setPricing] = useState<'fixed' | 'range'>('fixed');
  const [amount, setAmount] = useState('');
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  const [methods, setMethods] = useState<Method[] | null>(null);
  const [maxUses, setMaxUses] = useState('');
  const [expires, setExpires] = useState('');
  const [successUrl, setSuccessUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A fresh form each time it opens.
  useEffect(() => {
    if (!open) return;
    setKind('link');
    setTitle('');
    setDescription('');
    setPricing('fixed');
    setAmount('');
    setMin('');
    setMax('');
    setMethods(null);
    setMaxUses('');
    setExpires('');
    setSuccessUrl('');
    setError(null);
  }, [open]);

  const chosen = methods ?? settings.data?.defaultMethods ?? ['wallet', 'card'];
  const price = kind === 'static_qr' ? 'range' : pricing;
  const bad = (v: string) => v !== '' && !AMOUNT.test(v);
  const rangeWrong = min !== '' && max !== '' && !bad(min) && !bad(max) && Number(max) < Number(min);
  const usesWrong = maxUses !== '' && !/^[1-9]\d{0,6}$/.test(maxUses);
  const today = new Date();
  const todayYmd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const expiresWrong = expires !== '' && expires < todayYmd;
  const invalid =
    title.trim() === '' ||
    chosen.length === 0 ||
    usesWrong ||
    expiresWrong ||
    (price === 'fixed' ? amount === '' || bad(amount) : bad(min) || bad(max) || rangeWrong);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      const l = await merchantApi.createLink(id!, mode, {
        kind,
        title: title.trim(),
        description: description.trim() || undefined,
        asset,
        ...(price === 'fixed' ? { amount } : { minAmount: min || undefined, maxAmount: max || undefined }),
        allowedMethods: chosen,
        maxUses: maxUses ? Number(maxUses) : undefined,
        // The end of the chosen day where the merchant is, as an instant.
        expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : undefined,
        successUrl: successUrl.trim() || undefined,
      });
      onCreated(l);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={t('m.links.new')}
      description={t('m.links.newBody')}
      onClose={onClose}
      busy={busy}
      wide
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button type="submit" form="new-link" loading={busy} disabled={invalid}>
            {t('m.links.create')}
          </Button>
        </>
      }
    >
      <form id="new-link" onSubmit={(e) => void create(e)} className="space-y-4">
        <fieldset>
          <legend className="mb-2 text-sm font-medium">{t('m.links.kind')}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {(['link', 'static_qr'] as const).map((k) => (
              <label key={k} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm', kind === k ? 'border-primary bg-primary/5' : 'border-border hover:bg-surface-2')}>
                <input type="radio" name="kind" className="mt-0.5 accent-[var(--color-primary)]" checked={kind === k} onChange={() => setKind(k)} />
                <span>
                  <span className="block font-medium">{t(`m.links.kind.${k}` as MessageKey)}</span>
                  <span className="block text-xs text-muted">{t(`m.links.kindHint.${k}` as MessageKey)}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <Field label={t('m.links.titleField')} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} required hint={t('m.links.titleHint')} />
        <TextArea label={t('m.common.description')} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} rows={2} hint={t('m.common.optional')} />
        {kind === 'link' && (
          <fieldset>
            <legend className="mb-2 text-sm font-medium">{t('m.buttons.pricing')}</legend>
            <div className="flex flex-wrap gap-2">
              {(['fixed', 'range'] as const).map((p) => (
                <label key={p} className={cn('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm', pricing === p ? 'border-primary bg-primary/5' : 'border-border')}>
                  <input type="radio" name="link-pricing" className="accent-[var(--color-primary)]" checked={pricing === p} onChange={() => setPricing(p)} />
                  {t(`m.buttons.pricing.${p}` as MessageKey)}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {price === 'fixed' ? (
          <Field label={t('m.checkout.amount', { asset })} inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value.trim())} error={bad(amount) ? t('m.refund.malformed') : null} required />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('m.buttons.min', { asset })} inputMode="decimal" dir="ltr" value={min} onChange={(e) => setMin(e.target.value.trim())} error={bad(min) ? t('m.refund.malformed') : null} hint={t('m.common.optional')} />
            <Field
              label={t('m.buttons.max', { asset })}
              inputMode="decimal"
              dir="ltr"
              value={max}
              onChange={(e) => setMax(e.target.value.trim())}
              error={bad(max) ? t('m.refund.malformed') : rangeWrong ? t('m.buttons.maxBelowMin') : null}
              hint={t('m.common.optional')}
            />
          </div>
        )}
        <CheckboxGroup
          legend={t('m.checkout.methods')}
          value={chosen}
          onChange={setMethods}
          options={[
            { value: 'wallet', label: t('m.method.wallet'), hint: t('m.checkout.walletHint') },
            { value: 'card', label: t('m.method.card'), hint: t('m.checkout.cardHint') },
          ]}
        />
        {chosen.length === 0 && (
          <p className="text-xs text-danger" role="alert">
            {t('m.checkout.needMethod')}
          </p>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('m.links.maxUses')} inputMode="numeric" dir="ltr" value={maxUses} onChange={(e) => setMaxUses(e.target.value.trim())} error={usesWrong ? t('m.links.maxUsesBad') : null} hint={t('m.links.maxUsesHint')} />
          <Field label={t('m.links.expiresOn')} type="date" dir="ltr" min={todayYmd} value={expires} onChange={(e) => setExpires(e.target.value)} error={expiresWrong ? t('m.links.expiresBad') : null} hint={t('m.links.expiresHint')} />
        </div>
        <Field label={t('m.checkout.successUrl')} type="url" dir="ltr" value={successUrl} onChange={(e) => setSuccessUrl(e.target.value)} placeholder="https://" hint={t('m.checkout.urlHint')} />
        {error && <Notice tone="danger">{error}</Notice>}
      </form>
    </Modal>
  );
}
