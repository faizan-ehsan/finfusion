'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { BadgeCheck, Palette, Wallet } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Merchant } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { DateText, DefinitionList, Notice, Panel, PortalPage, StatusBadge, TextArea, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #32 — the business's profile: what customers see (name, support
 * contacts, brand colour), what the reviewer verified (read-only here; changed
 * through verification), and where its money goes — the owner's own FinFusion
 * wallet, the only payout destination there is (S29).
 */

const COLOUR = /^#[0-9A-Fa-f]{6}$/;
const DESCRIPTOR = /^[A-Z0-9 .*&-]{5,22}$/;

export default function BusinessSettingsPage() {
  const t = useT();
  const { merchant } = useM();
  if (!merchant) return null;
  return (
    <PortalPage title={t('m.settings.businessTitle')} description={t('m.settings.businessSubtitle')} perm="merchant:read">
      <ProfileForm key={merchant.id} merchant={merchant} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Panel
          title={t('m.settings.verified')}
          description={t('m.settings.verifiedBody')}
          actions={
            <Link href="/m/onboard" className="text-sm font-medium text-primary hover:underline">
              {t('m.settings.openVerification')}
            </Link>
          }
        >
          <DefinitionList
            items={[
              { label: t('m.biz.legalName'), value: merchant.legalName ?? t('m.common.notSet') },
              { label: t('m.biz.type'), value: merchant.businessType ? t(`m.biz.type.${merchant.businessType}` as MessageKey) : t('m.common.notSet') },
              { label: t('m.onboard.country'), value: merchant.country },
              { label: t('m.biz.mcc'), value: merchant.mcc ? `${merchant.mcc} — ${t(`m.mcc.${merchant.mcc}` as MessageKey)}` : t('m.common.notSet') },
              { label: t('m.common.status'), value: <StatusBadge status={merchant.kyb.status} /> },
              { label: t('m.settings.liveSince'), value: merchant.liveEnabledAt ? <DateText iso={merchant.liveEnabledAt} /> : t('m.settings.notLive') },
            ]}
          />
        </Panel>
        <Panel title={t('m.settings.payouts')} description={t('m.settings.payoutsBody')}>
          <div className="flex items-start gap-3 rounded-xl border border-border p-4">
            <Wallet className="mt-0.5 h-5 w-5 text-primary" aria-hidden />
            <div className="text-sm">
              <p className="font-medium">{t('m.settings.payoutWallet')}</p>
              <p className="mt-0.5 text-muted">{t('m.settings.payoutWalletBody', { asset: merchant.defaultAsset })}</p>
              <Link href="/m/balance" className="mt-2 inline-block font-medium text-primary hover:underline">
                {t('m.settings.toBalance')}
              </Link>
            </div>
          </div>
        </Panel>
      </div>
    </PortalPage>
  );
}

function ProfileForm({ merchant }: { merchant: Merchant }) {
  const t = useT();
  const errorText = useErrorText();
  const { can, refresh } = useM();
  const editable = can('settings:write');
  const initial = () => ({
    displayName: merchant.displayName,
    website: merchant.website ?? '',
    description: merchant.description ?? '',
    supportEmail: merchant.supportEmail ?? '',
    supportPhone: merchant.supportPhone ?? '',
    statementDescriptor: merchant.statementDescriptor ?? '',
    brandColor: merchant.brandColor,
    vatNumber: merchant.vatNumber ?? '',
  });
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setSaved(false), [form]);
  const set = (k: keyof ReturnType<typeof initial>) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const colourBad = !COLOUR.test(form.brandColor);
  const descriptorBad = form.statementDescriptor !== '' && !DESCRIPTOR.test(form.statementDescriptor);
  const nameBad = form.displayName.trim().length < 2;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (colourBad || descriptorBad || nameBad) return;
    setBusy(true);
    setError(null);
    try {
      await merchantApi.update(merchant.id, {
        displayName: form.displayName.trim(),
        website: form.website || undefined,
        description: form.description || undefined,
        supportEmail: form.supportEmail || undefined,
        supportPhone: form.supportPhone || undefined,
        statementDescriptor: form.statementDescriptor || undefined,
        brandColor: form.brandColor,
        vatNumber: form.vatNumber || undefined,
      });
      await refresh();
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.settings.profile')} description={t('m.settings.profileBody')}>
      {!editable && <Notice tone="info" className="mb-4">{t('m.settings.readOnly')}</Notice>}
      <form onSubmit={(e) => void save(e)} className="grid gap-4 sm:grid-cols-2">
        <Field label={t('m.onboard.displayName')} value={form.displayName} onChange={set('displayName')} disabled={!editable} maxLength={60} required error={nameBad ? t('m.onboard.displayNameShort') : null} />
        <div className="space-y-1.5">
          <label htmlFor="brand-colour" className="block text-sm font-medium">
            {t('m.settings.brandColour')}
          </label>
          <div className="flex items-center gap-2">
            <input
              type="color"
              aria-label={t('m.settings.brandPicker')}
              value={COLOUR.test(form.brandColor) ? form.brandColor : '#4F46E5'}
              onChange={(e) => setForm((f) => ({ ...f, brandColor: e.target.value.toUpperCase() }))}
              disabled={!editable}
              className="h-11 w-14 cursor-pointer rounded-lg border border-border bg-surface p-1"
            />
            <input
              id="brand-colour"
              dir="ltr"
              value={form.brandColor}
              onChange={(e) => setForm((f) => ({ ...f, brandColor: e.target.value.toUpperCase() }))}
              disabled={!editable}
              maxLength={7}
              aria-invalid={colourBad}
              aria-describedby="brand-colour-hint"
              className="h-11 w-32 rounded-lg border border-border bg-surface px-3 font-mono text-sm outline-none focus:border-primary focus:ring-4 focus:ring-primary/12"
            />
            <Palette className="h-4 w-4 text-muted" aria-hidden />
          </div>
          <p id="brand-colour-hint" className={colourBad ? 'text-xs text-danger' : 'text-xs text-muted'}>
            {colourBad ? t('m.settings.brandBad') : t('m.settings.brandHint')}
          </p>
        </div>
        <Field label={t('m.biz.supportEmail')} type="email" dir="ltr" value={form.supportEmail} onChange={set('supportEmail')} disabled={!editable} autoComplete="email" />
        <Field label={t('m.biz.supportPhone')} type="tel" dir="ltr" value={form.supportPhone} onChange={set('supportPhone')} disabled={!editable} autoComplete="tel" />
        <Field label={t('m.biz.website')} type="url" dir="ltr" value={form.website} onChange={set('website')} disabled={!editable} placeholder="https://" />
        <Field
          label={t('m.biz.descriptor')}
          dir="ltr"
          value={form.statementDescriptor}
          onChange={(e) => setForm((f) => ({ ...f, statementDescriptor: e.target.value.toUpperCase() }))}
          disabled={!editable}
          maxLength={22}
          hint={t('m.biz.descriptorHint')}
          error={descriptorBad ? t('m.biz.descriptorBad') : null}
        />
        <Field label={t('m.biz.vat')} dir="ltr" value={form.vatNumber} onChange={set('vatNumber')} disabled={!editable} hint={t('m.settings.vatHint')} />
        <div className="sm:col-span-2">
          <TextArea label={t('m.biz.description')} value={form.description} onChange={set('description')} disabled={!editable} maxLength={500} />
        </div>
        {error && (
          <div className="sm:col-span-2">
            <Notice tone="danger">{error}</Notice>
          </div>
        )}
        {editable && (
          <div className="flex items-center justify-end gap-3 sm:col-span-2">
            {saved && (
              <span className="flex items-center gap-1.5 text-sm text-success" role="status">
                <BadgeCheck className="h-4 w-4" aria-hidden />
                {t('m.common.saved')}
              </span>
            )}
            <Button type="button" variant="ghost" onClick={() => setForm(initial())} disabled={busy}>
              {t('m.settings.reset')}
            </Button>
            <Button type="submit" loading={busy} disabled={colourBad || descriptorBad || nameBad}>
              {t('m.common.save')}
            </Button>
          </div>
        )}
      </form>
    </Panel>
  );
}
