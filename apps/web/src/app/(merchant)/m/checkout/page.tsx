'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, CreditCard, ExternalLink, Link2, Lock, Wallet } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type CheckoutSession, type CheckoutSettings, type Merchant, type Method } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, CheckboxGroup, CopyValue, DataTable, DateText, LoadMore, Money, Notice, Panel, PortalPage, StatusBadge, Switch, TextArea, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #10 — the hosted checkout: how it looks (logo, accent colour, a
 * message), what it accepts (wallet, card), how long a session lives, whether
 * it asks for an email, the terms it links — with a live preview beside the
 * form — and asking a customer to pay: a session made here, with its own
 * return addresses, and the link to send them.
 */

const HEX = /^#[0-9A-Fa-f]{6}$/;

export default function CheckoutConfigPage() {
  const t = useT();
  const { merchant } = useM();
  const settings = useMQ(['checkout-settings'], (m) => merchantApi.settings(m));
  if (!merchant) return null;
  return (
    <PortalPage title={t('m.checkout.title')} description={t('m.checkout.subtitle')} perm="merchant:read">
      {settings.error ? (
        <ApiErrorNotice error={settings.error} onRetry={() => void settings.refetch()} />
      ) : !settings.data ? (
        <RowSkeleton rows={6} />
      ) : (
        <SettingsEditor key={settings.data.updatedAt ?? 'new'} merchant={merchant} settings={settings.data} />
      )}
      <RequestPayment merchant={merchant} />
    </PortalPage>
  );
}

function SettingsEditor({ merchant, settings }: { merchant: Merchant; settings: CheckoutSettings }) {
  const t = useT();
  const errorText = useErrorText();
  const client = useQueryClient();
  const { can, id } = useM();
  const editable = can('checkout:manage');
  const [form, setForm] = useState({
    logoUrl: settings.logoUrl ?? '',
    accentColor: settings.accentColor ?? '',
    defaultMethods: settings.defaultMethods,
    sessionTtlMinutes: String(settings.sessionTtlMinutes),
    collectEmail: settings.collectEmail,
    customMessage: settings.customMessage ?? '',
    termsUrl: settings.termsUrl ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setSaved(false), [form]);
  const colourBad = form.accentColor !== '' && !HEX.test(form.accentColor);
  const ttl = Number(form.sessionTtlMinutes);
  const ttlBad = !Number.isInteger(ttl) || ttl < 5 || ttl > 1440;
  const noMethod = form.defaultMethods.length === 0;
  const accent = HEX.test(form.accentColor) ? form.accentColor : merchant.brandColor;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (colourBad || ttlBad || noMethod) return;
    setBusy(true);
    setError(null);
    try {
      const next = await merchantApi.putSettings(id!, {
        logoUrl: form.logoUrl.trim() || null,
        accentColor: form.accentColor.trim() || null,
        defaultMethods: form.defaultMethods,
        sessionTtlMinutes: ttl,
        collectEmail: form.collectEmail,
        customMessage: form.customMessage.trim() || null,
        termsUrl: form.termsUrl.trim() || null,
      });
      client.setQueryData(['m', id, 'test', 'checkout-settings'], next);
      client.setQueryData(['m', id, 'live', 'checkout-settings'], next);
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6 xl:grid-cols-[1fr_24rem]">
      <Panel title={t('m.checkout.branding')} description={t('m.checkout.brandingBody')}>
        <form onSubmit={(e) => void save(e)} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('m.checkout.logo')} type="url" dir="ltr" value={form.logoUrl} onChange={(e) => setForm((f) => ({ ...f, logoUrl: e.target.value }))} disabled={!editable} placeholder="https://" hint={t('m.checkout.logoHint')} />
            <div className="space-y-1.5">
              <label htmlFor="accent" className="block text-sm font-medium">
                {t('m.checkout.accent')}
              </label>
              <div className="flex items-center gap-2">
                <input type="color" aria-label={t('m.checkout.accentPicker')} value={accent} onChange={(e) => setForm((f) => ({ ...f, accentColor: e.target.value.toUpperCase() }))} disabled={!editable} className="h-11 w-14 cursor-pointer rounded-lg border border-border bg-surface p-1" />
                <input id="accent" dir="ltr" value={form.accentColor} onChange={(e) => setForm((f) => ({ ...f, accentColor: e.target.value.toUpperCase() }))} disabled={!editable} maxLength={7} placeholder={merchant.brandColor} aria-invalid={colourBad} className="h-11 w-32 rounded-lg border border-border bg-surface px-3 font-mono text-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/12" />
              </div>
              <p className={cn('text-xs', colourBad ? 'text-danger' : 'text-muted')}>{colourBad ? t('m.settings.brandBad') : t('m.checkout.accentHint')}</p>
            </div>
          </div>
          <TextArea label={t('m.checkout.message')} value={form.customMessage} onChange={(e) => setForm((f) => ({ ...f, customMessage: e.target.value }))} disabled={!editable} maxLength={280} rows={2} hint={t('m.checkout.messageHint')} />
          <CheckboxGroup<Method>
            legend={t('m.checkout.methods')}
            value={form.defaultMethods}
            onChange={(v) => editable && setForm((f) => ({ ...f, defaultMethods: v }))}
            options={[
              { value: 'wallet', label: t('m.method.wallet'), hint: t('m.checkout.walletHint') },
              { value: 'card', label: t('m.method.card'), hint: t('m.checkout.cardHint') },
            ]}
          />
          {noMethod && <p className="text-xs text-danger" role="alert">{t('m.checkout.needMethod')}</p>}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('m.checkout.ttl')} type="number" inputMode="numeric" dir="ltr" min={5} max={1440} value={form.sessionTtlMinutes} onChange={(e) => setForm((f) => ({ ...f, sessionTtlMinutes: e.target.value }))} disabled={!editable} error={ttlBad ? t('m.checkout.ttlBad') : null} hint={t('m.checkout.ttlHint')} />
            <Field label={t('m.checkout.terms')} type="url" dir="ltr" value={form.termsUrl} onChange={(e) => setForm((f) => ({ ...f, termsUrl: e.target.value }))} disabled={!editable} placeholder="https://" />
          </div>
          <Switch checked={form.collectEmail} onChange={(v) => setForm((f) => ({ ...f, collectEmail: v }))} disabled={!editable} label={t('m.checkout.collectEmail')} description={t('m.checkout.collectEmailHint')} />
          {error && <Notice tone="danger">{error}</Notice>}
          {editable && (
            <div className="flex items-center justify-end gap-3">
              {saved && (
                <span className="flex items-center gap-1.5 text-sm text-success" role="status">
                  <BadgeCheck className="h-4 w-4" aria-hidden />
                  {t('m.common.saved')}
                </span>
              )}
              <Button type="submit" loading={busy} disabled={colourBad || ttlBad || noMethod}>
                {t('m.common.save')}
              </Button>
            </div>
          )}
        </form>
      </Panel>
      <Panel title={t('m.checkout.preview')} description={t('m.checkout.previewBody')}>
        <div aria-hidden className="overflow-hidden rounded-2xl border border-border bg-bg">
          <div className="flex items-center gap-3 border-b border-border p-4">
            {form.logoUrl ? (
              /* A preview of the merchant's own logo URL, on any host: a plain <img>, since next/image would need every host allowlisted. */
              <img src={form.logoUrl} alt="" className="h-9 w-9 rounded-lg object-cover" />
            ) : (
              <span className="grid h-9 w-9 place-items-center rounded-lg text-sm font-bold text-white" style={{ backgroundColor: accent }}>
                {merchant.displayName.slice(0, 1).toUpperCase()}
              </span>
            )}
            <div>
              <p className="font-semibold">{merchant.displayName}</p>
              <p className="text-xs text-muted">{t('checkout.title')}</p>
            </div>
          </div>
          <div className="space-y-3 p-4">
            {form.customMessage && <p className="text-sm text-muted">{form.customMessage}</p>}
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted">{t('checkout.total')}</span>
              <Money value="25.00" asset={merchant.defaultAsset} strong />
            </div>
            {form.defaultMethods.includes('wallet') && (
              <div className="flex items-center gap-2 rounded-lg border-2 px-3 py-2 text-sm" style={{ borderColor: accent }}>
                <Wallet className="h-4 w-4" />
                {t('checkout.methodWallet')}
              </div>
            )}
            {form.defaultMethods.includes('card') && (
              <div className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm">
                <CreditCard className="h-4 w-4" />
                {t('checkout.methodCard')}
              </div>
            )}
            {form.collectEmail && <div className="h-9 rounded-lg border border-border px-3 py-2 text-xs text-muted">{t('checkout.testEmail')}</div>}
            <div className="rounded-lg px-3 py-2.5 text-center text-sm font-semibold text-white" style={{ backgroundColor: accent }}>
              {t('checkout.payButton', { amount: '25.00', asset: merchant.defaultAsset })}
            </div>
            <p className="flex items-center justify-center gap-1 text-xs text-muted">
              <Lock className="h-3 w-3" />
              {t('checkout.secured')}
            </p>
          </div>
        </div>
      </Panel>
    </div>
  );
}

function RequestPayment({ merchant }: { merchant: Merchant }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode, can } = useM();
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [reference, setReference] = useState('');
  const [email, setEmail] = useState('');
  const [successUrl, setSuccessUrl] = useState('');
  const [cancelUrl, setCancelUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<CheckoutSession | null>(null);
  const sessions = usePaged<CheckoutSession>((cursor) => merchantApi.sessions(id!, mode, { limit: 10, cursor }), [id, mode, made?.id]);
  const amountBad = amount !== '' && !/^\d{1,9}(\.\d{1,2})?$/.test(amount);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (amountBad || amount === '') return;
    setBusy(true);
    setError(null);
    try {
      setMade(
        await merchantApi.createSession(id!, mode, {
          amount,
          asset: merchant.defaultAsset,
          description: description.trim() || undefined,
          orderReference: reference.trim() || undefined,
          customerEmail: email.trim() || undefined,
          successUrl: successUrl.trim() || undefined,
          cancelUrl: cancelUrl.trim() || undefined,
        }),
      );
      setAmount('');
      setDescription('');
      setReference('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const columns: Array<Column<CheckoutSession>> = [
    { key: 'amount', header: t('m.common.amount'), cell: (s) => <Money value={s.amount} asset={s.asset} strong /> },
    { key: 'status', header: t('m.common.status'), cell: (s) => <StatusBadge status={s.status} /> },
    { key: 'source', header: t('m.common.source'), cell: (s) => t(`m.source.${s.source}` as MessageKey), hideBelow: 'sm' },
    { key: 'ref', header: t('m.common.reference'), cell: (s) => <bdi>{s.orderReference ?? s.description ?? '—'}</bdi>, hideBelow: 'md' },
    { key: 'open', header: t('m.checkout.link'), cell: (s) => (s.status === 'open' ? <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">{t('m.checkout.openLink')}<ExternalLink className="h-3.5 w-3.5" aria-hidden /></a> : '—') },
    { key: 'date', header: t('m.common.created'), cell: (s) => <DateText iso={s.createdAt} relative />, align: 'end' },
  ];

  return (
    <Panel title={t('m.checkout.request')} description={t('m.checkout.requestBody')}>
      {can('checkout:manage') && (
        <form onSubmit={(e) => void create(e)} className="grid gap-4 sm:grid-cols-2">
          <Field label={t('m.checkout.amount', { asset: merchant.defaultAsset })} inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value.trim())} required error={amountBad ? t('m.refund.malformed') : null} />
          <Field label={t('m.common.description')} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} />
          <Field label={t('m.common.reference')} dir="ltr" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} hint={t('m.checkout.referenceHint')} />
          <Field label={t('m.checkout.customerEmail')} type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} />
          <Field label={t('m.checkout.successUrl')} type="url" dir="ltr" value={successUrl} onChange={(e) => setSuccessUrl(e.target.value)} placeholder="https://" hint={t('m.checkout.urlHint')} />
          <Field label={t('m.checkout.cancelUrl')} type="url" dir="ltr" value={cancelUrl} onChange={(e) => setCancelUrl(e.target.value)} placeholder="https://" />
          {error && (
            <div className="sm:col-span-2">
              <Notice tone="danger">{error}</Notice>
            </div>
          )}
          <div className="sm:col-span-2">
            <Button type="submit" loading={busy} disabled={amount === '' || amountBad}>
              <Link2 className="h-4 w-4" aria-hidden />
              {t('m.checkout.create')}
            </Button>
          </div>
        </form>
      )}
      {made && (
        <div className="mt-4 space-y-2">
          <Notice tone="success" title={t('m.checkout.made', { amount: made.amount, asset: made.asset })}>
            {t('m.checkout.madeBody')} <DateText iso={made.expiresAt} time />
          </Notice>
          <CopyValue label={t('m.checkout.link')} value={made.url} />
        </div>
      )}
      <h3 className="mb-2 mt-6 text-sm font-medium">{t('m.checkout.recent')}</h3>
      <DataTable caption={t('m.checkout.recent')} columns={columns} rows={sessions.rows} rowKey={(s) => s.id} loading={sessions.loading} error={sessions.error} onRetry={() => void sessions.reload()} empty={<p className="text-sm text-muted">{t('m.checkout.noSessions')}</p>} />
      <LoadMore hasMore={sessions.hasMore} loading={sessions.loading} onMore={() => void sessions.more()} shown={sessions.rows?.length ?? 0} />
    </Panel>
  );
}
