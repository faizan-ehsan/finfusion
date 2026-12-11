'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, Building2, CheckCircle2, CircleAlert, FileUp, Hourglass, Mail, Plus, Trash2, UserPlus } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import { cn } from '@/lib/cn';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type BusinessType, type Kyb, type KybDocument, type Merchant } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Stepper } from '@/components/ui/stepper';
import { RowSkeleton } from '@/components/pay/shared';
import { ApiErrorNotice, DateText, Notice, Panel, PortalPage, SelectField, StatusBadge, TextArea, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #1 — register a business and verify it (KYB). The only portal page a
 * person can reach without a business: it is where a business is created, and
 * where an invitation to join someone else's is accepted.
 *
 * Verification is four steps — details, owners, documents, review — over the
 * same checklist the service enforces at submit (`kybChecklist`), so the page
 * can never call something complete that the server would refuse.
 *
 * In the sandbox the document check is simulated by identity-kyc: what is sent
 * is a storage key derived from the chosen file's name, and some uploads are
 * deliberately "unreadable" so the re-upload path is exercised. The page says so.
 */

const COUNTRIES = ['PK', 'AE', 'SA', 'GB', 'US'] as const;
const CURRENCIES = ['USD', 'PKR', 'EUR', 'GBP', 'AED'] as const;
const BUSINESS_TYPES: BusinessType[] = ['individual', 'sole_proprietor', 'partnership', 'company', 'nonprofit'];
const MCCS = ['5812', '5814', '5411', '5999', '5651', '5732', '7372', '7399', '8299', '7011', '4121', '8398'] as const;
const DOCUMENTS: KybDocument[] = ['incorporation', 'ubo_declaration', 'director_id'];
const DESCRIPTOR = /^[A-Z0-9 .*&-]{5,22}$/;

function useRegionName() {
  const { locale } = useDirection();
  return useMemo(() => {
    const regions = new Intl.DisplayNames([locale === 'ur' ? 'ur' : 'en'], { type: 'region' });
    const currencies = new Intl.DisplayNames([locale === 'ur' ? 'ur' : 'en'], { type: 'currency' });
    return { region: (c: string) => regions.of(c) ?? c, currency: (c: string) => `${c} — ${currencies.of(c) ?? c}` };
  }, [locale]);
}

export default function OnboardPage() {
  // `useSearchParams` reads the URL, which a static prerender does not have.
  return (
    <Suspense fallback={<RowSkeleton rows={3} />}>
      <Onboard />
    </Suspense>
  );
}

function Onboard() {
  const t = useT();
  const params = useSearchParams();
  const { businesses, merchant } = useM();
  const creating = params.get('new') === '1' || businesses.length === 0;

  return (
    <PortalPage title={creating ? t('m.onboard.titleNew') : t('m.onboard.title')} description={creating ? t('m.onboard.subtitleNew') : t('m.onboard.subtitle')}>
      <Invitations />
      {creating ? <CreateBusiness /> : merchant ? <Verification merchant={merchant} /> : <RowSkeleton rows={3} />}
    </PortalPage>
  );
}

function Invitations() {
  const t = useT();
  const router = useRouter();
  const errorText = useErrorText();
  const { switchTo, refresh } = useM();
  const client = useQueryClient();
  const q = useQuery({ queryKey: ['m-invites'], queryFn: () => merchantApi.myInvites() });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const invites = q.data?.data ?? [];
  if (invites.length === 0) return null;

  async function answer(id: string, accept: boolean) {
    setBusy(id);
    setError(null);
    try {
      if (accept) {
        const r = await merchantApi.acceptInvite(id);
        await refresh();
        switchTo(r.merchantId);
        router.push('/m');
      } else {
        await merchantApi.declineInvite(id);
      }
      await client.invalidateQueries({ queryKey: ['m-invites'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel title={t('m.onboard.invites')} description={t('m.onboard.invitesBody')}>
      {error && <Notice tone="danger">{error}</Notice>}
      <ul className="divide-y divide-border">
        {invites.map((i) => (
          <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="flex items-center gap-3">
              <span className="grid h-9 w-9 place-items-center rounded-lg text-sm font-bold text-white" style={{ backgroundColor: i.brandColor }} aria-hidden>
                {i.businessName.slice(0, 1).toUpperCase()}
              </span>
              <div>
                <p className="font-medium">
                  <bdi>{i.businessName}</bdi>
                </p>
                <p className="text-sm text-muted">
                  {t('m.onboard.inviteLine', { role: t(`m.role.${i.role}` as MessageKey), by: i.invitedBy })} · <DateText iso={i.expiresAt} />
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void answer(i.id, false)}>
                {t('m.onboard.decline')}
              </Button>
              <Button size="sm" loading={busy === i.id} disabled={busy !== null} onClick={() => void answer(i.id, true)}>
                <UserPlus className="h-4 w-4" aria-hidden />
                {t('m.onboard.accept')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function CreateBusiness() {
  const t = useT();
  const router = useRouter();
  const errorText = useErrorText();
  const { switchTo, refresh, businesses } = useM();
  const names = useRegionName();
  const [displayName, setDisplayName] = useState('');
  const [country, setCountry] = useState<string>('PK');
  const [asset, setAsset] = useState<string>('USD');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tooShort = displayName.trim().length > 0 && displayName.trim().length < 2;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (displayName.trim().length < 2) return;
    setBusy(true);
    setError(null);
    try {
      const m = await merchantApi.create({ displayName: displayName.trim(), country, defaultAsset: asset });
      switchTo(m.id);
      await refresh();
      router.replace('/m/onboard');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.onboard.createTitle')} description={t('m.onboard.createBody')}>
      <form onSubmit={(e) => void submit(e)} className="grid max-w-xl gap-4">
        <Field label={t('m.onboard.displayName')} hint={t('m.onboard.displayNameHint')} value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={60} required error={tooShort ? t('m.onboard.displayNameShort') : null} autoComplete="organization" />
        <SelectField label={t('m.onboard.country')} value={country} onChange={(e) => setCountry(e.target.value)} options={COUNTRIES.map((c) => ({ value: c, label: names.region(c) }))} />
        <SelectField label={t('m.onboard.currency')} hint={t('m.onboard.currencyHint')} value={asset} onChange={(e) => setAsset(e.target.value)} options={CURRENCIES.map((c) => ({ value: c, label: names.currency(c) }))} />
        {error && <Notice tone="danger">{error}</Notice>}
        <Notice tone="info">{t('m.onboard.testFirst')}</Notice>
        <div className="flex gap-2">
          <Button type="submit" loading={busy} disabled={displayName.trim().length < 2}>
            <Building2 className="h-4 w-4" aria-hidden />
            {t('m.onboard.create')}
          </Button>
          {businesses.length > 0 && (
            <Button type="button" variant="ghost" onClick={() => router.push('/m')}>
              {t('m.common.cancel')}
            </Button>
          )}
        </div>
      </form>
    </Panel>
  );
}

// --- Verification ---------------------------------------------------------------------------------

function Verification({ merchant }: { merchant: Merchant }) {
  const t = useT();
  const { can } = useM();
  const kyb = useQuery({ queryKey: ['m', merchant.id, 'kyb'], queryFn: () => merchantApi.kyb(merchant.id) });
  const [step, setStep] = useState(0);
  const started = useRef(false);

  // Open on the first step that still needs something, once.
  useEffect(() => {
    if (!kyb.data || started.current) return;
    started.current = true;
    const c = kyb.data.checklist;
    setStep(c.details.length > 0 ? 0 : c.owners.length > 0 ? 1 : c.documents.length > 0 ? 2 : 3);
  }, [kyb.data]);

  if (kyb.error) return <ApiErrorNotice error={kyb.error} onRetry={() => void kyb.refetch()} />;
  if (!kyb.data) return <RowSkeleton rows={4} />;
  const k = kyb.data;
  const editable = (k.status === 'not_started' || k.status === 'draft' || k.status === 'more_info') && can('kyb:manage');

  if (k.status === 'approved' || k.status === 'in_review' || k.status === 'rejected') return <KybStatus kyb={k} merchant={merchant} />;

  const steps = [t('m.onboard.step.details'), t('m.onboard.step.owners'), t('m.onboard.step.documents'), t('m.onboard.step.review')];
  return (
    <div className="space-y-6">
      {k.status === 'more_info' && (
        <Notice tone="warning" title={t('m.onboard.moreInfo')}>
          {k.reason ? <bdi>{k.reason}</bdi> : t('m.onboard.moreInfoBody')}
        </Notice>
      )}
      {!can('kyb:manage') && <Notice tone="info">{t('m.onboard.readOnly')}</Notice>}
      <nav aria-label={t('m.onboard.stepsLabel')}>
        <Stepper steps={steps} current={step} />
        <p className="sr-only" aria-live="polite">
          {t('m.onboard.stepOf', { step: step + 1, total: steps.length, name: steps[step] })}
        </p>
      </nav>
      {step === 0 && <DetailsStep merchant={merchant} locked={k.status !== 'not_started' && k.status !== 'draft' && k.status !== 'more_info'} editable={editable || can('settings:write')} onNext={() => setStep(1)} />}
      {step === 1 && <OwnersStep merchant={merchant} editable={editable} onBack={() => setStep(0)} onNext={() => setStep(2)} />}
      {step === 2 && <DocumentsStep merchant={merchant} kyb={k} editable={editable} onBack={() => setStep(1)} onNext={() => setStep(3)} />}
      {step === 3 && <ReviewStep merchant={merchant} kyb={k} editable={editable} onBack={() => setStep(2)} onGo={setStep} />}
    </div>
  );
}

function DetailsStep({ merchant, locked, editable, onNext }: { merchant: Merchant; locked: boolean; editable: boolean; onNext: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { refresh } = useM();
  const client = useQueryClient();
  const [form, setForm] = useState({
    legalName: merchant.legalName ?? '',
    businessType: merchant.businessType ?? '',
    mcc: merchant.mcc ?? '',
    website: merchant.website ?? '',
    description: merchant.description ?? '',
    supportEmail: merchant.supportEmail ?? '',
    supportPhone: merchant.supportPhone ?? '',
    statementDescriptor: merchant.statementDescriptor ?? '',
    vatNumber: merchant.vatNumber ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const descriptorBad = form.statementDescriptor !== '' && !DESCRIPTOR.test(form.statementDescriptor);
  const missing = !form.legalName || !form.businessType || !form.mcc || !form.supportEmail || !form.statementDescriptor || (!form.website && !form.description);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (descriptorBad) return;
    setBusy(true);
    setError(null);
    try {
      await merchantApi.update(merchant.id, {
        ...(locked ? {} : { legalName: form.legalName || undefined, businessType: (form.businessType || undefined) as BusinessType | undefined }),
        mcc: form.mcc || undefined,
        website: form.website || undefined,
        description: form.description || undefined,
        supportEmail: form.supportEmail || undefined,
        supportPhone: form.supportPhone || undefined,
        statementDescriptor: form.statementDescriptor || undefined,
        vatNumber: form.vatNumber || undefined,
      });
      await Promise.all([refresh(), client.invalidateQueries({ queryKey: ['m', merchant.id, 'kyb'] })]);
      onNext();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.onboard.step.details')} description={t('m.onboard.detailsBody')}>
      <form onSubmit={(e) => void save(e)} className="grid gap-4 sm:grid-cols-2">
        <Field label={t('m.biz.legalName')} value={form.legalName} onChange={set('legalName')} disabled={!editable || locked} maxLength={120} required autoComplete="organization" hint={locked ? t('m.biz.lockedHint') : undefined} />
        <SelectField
          label={t('m.biz.type')}
          value={form.businessType}
          onChange={set('businessType')}
          disabled={!editable || locked}
          options={[{ value: '', label: t('m.biz.choose') }, ...BUSINESS_TYPES.map((b) => ({ value: b, label: t(`m.biz.type.${b}` as MessageKey) }))]}
        />
        <SelectField label={t('m.biz.mcc')} hint={t('m.biz.mccHint')} value={form.mcc} onChange={set('mcc')} disabled={!editable} options={[{ value: '', label: t('m.biz.choose') }, ...MCCS.map((c) => ({ value: c, label: `${c} — ${t(`m.mcc.${c}` as MessageKey)}` }))]} />
        <Field label={t('m.biz.website')} type="url" dir="ltr" value={form.website} onChange={set('website')} disabled={!editable} placeholder="https://" hint={t('m.biz.websiteHint')} />
        <Field label={t('m.biz.supportEmail')} type="email" dir="ltr" value={form.supportEmail} onChange={set('supportEmail')} disabled={!editable} required autoComplete="email" />
        <Field label={t('m.biz.supportPhone')} type="tel" dir="ltr" value={form.supportPhone} onChange={set('supportPhone')} disabled={!editable} autoComplete="tel" />
        <Field
          label={t('m.biz.descriptor')}
          dir="ltr"
          value={form.statementDescriptor}
          onChange={(e) => setForm((f) => ({ ...f, statementDescriptor: e.target.value.toUpperCase() }))}
          disabled={!editable}
          maxLength={22}
          required
          hint={t('m.biz.descriptorHint')}
          error={descriptorBad ? t('m.biz.descriptorBad') : null}
        />
        <Field label={t('m.biz.vat')} dir="ltr" value={form.vatNumber} onChange={set('vatNumber')} disabled={!editable} hint={t('m.common.optional')} />
        <div className="sm:col-span-2">
          <TextArea label={t('m.biz.description')} value={form.description} onChange={set('description')} disabled={!editable} maxLength={500} hint={t('m.biz.descriptionHint')} />
        </div>
        {error && (
          <div className="sm:col-span-2">
            <Notice tone="danger">{error}</Notice>
          </div>
        )}
        <div className="flex items-center justify-between gap-3 sm:col-span-2">
          <p className="text-sm text-muted">{missing ? t('m.onboard.detailsMissing') : t('m.onboard.detailsReady')}</p>
          {editable ? (
            <Button type="submit" loading={busy} disabled={descriptorBad}>
              {t('m.onboard.saveContinue')}
            </Button>
          ) : (
            <Button type="button" onClick={onNext}>
              {t('action.continue')}
            </Button>
          )}
        </div>
      </form>
    </Panel>
  );
}

interface OwnerRow {
  fullName: string;
  ownershipPct: string;
  nationality: string;
  isDirector: boolean;
}

function OwnersStep({ merchant, editable, onBack, onNext }: { merchant: Merchant; editable: boolean; onBack: () => void; onNext: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const names = useRegionName();
  const { refresh } = useM();
  const client = useQueryClient();
  const [rows, setRows] = useState<OwnerRow[]>(
    merchant.ubos.length > 0
      ? merchant.ubos.map((u) => ({ fullName: u.fullName, ownershipPct: String(u.ownershipPct), nationality: u.nationality, isDirector: u.isDirector }))
      : [{ fullName: '', ownershipPct: '100', nationality: merchant.country, isDirector: true }],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = rows.reduce((s, r) => s + (Number(r.ownershipPct) || 0), 0);
  const issues: MessageKey[] = [];
  if (rows.length === 0) issues.push('m.onboard.owners.none');
  if (total > 100) issues.push('m.onboard.owners.over');
  if (rows.length > 0 && !rows.some((r) => r.isDirector)) issues.push('m.onboard.owners.noDirector');
  const incomplete = rows.some((r) => r.fullName.trim().length < 2 || r.ownershipPct === '' || Number(r.ownershipPct) < 0);

  const update = (i: number, patch: Partial<OwnerRow>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await merchantApi.setOwners(merchant.id, {
        ubos: rows.map((r) => ({ fullName: r.fullName.trim(), ownershipPct: Number(r.ownershipPct), nationality: r.nationality, isDirector: r.isDirector })),
      });
      await Promise.all([refresh(), client.invalidateQueries({ queryKey: ['m', merchant.id, 'kyb'] })]);
      onNext();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.onboard.step.owners')} description={t('m.onboard.ownersBody')}>
      <div className="space-y-4">
        {rows.map((r, i) => (
          <fieldset key={i} className="grid gap-3 rounded-xl border border-border p-4 sm:grid-cols-[2fr_1fr_1.5fr_auto] sm:items-end">
            <legend className="px-1 text-xs font-medium text-muted">{t('m.onboard.owners.person', { n: i + 1 })}</legend>
            <Field label={t('m.onboard.owners.name')} value={r.fullName} onChange={(e) => update(i, { fullName: e.target.value })} disabled={!editable} maxLength={120} autoComplete="name" />
            <Field label={t('m.onboard.owners.pct')} type="number" inputMode="numeric" min={0} max={100} dir="ltr" value={r.ownershipPct} onChange={(e) => update(i, { ownershipPct: e.target.value })} disabled={!editable} />
            <SelectField label={t('m.onboard.owners.nationality')} value={r.nationality} onChange={(e) => update(i, { nationality: e.target.value })} disabled={!editable} options={COUNTRIES.map((c) => ({ value: c, label: names.region(c) }))} />
            <div className="flex items-center gap-3 sm:pb-2.5">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="accent-[var(--color-primary)]" checked={r.isDirector} onChange={(e) => update(i, { isDirector: e.target.checked })} disabled={!editable} />
                {t('m.onboard.owners.director')}
              </label>
              {editable && rows.length > 1 && (
                <button type="button" onClick={() => setRows((all) => all.filter((_, j) => j !== i))} aria-label={t('m.onboard.owners.remove', { n: i + 1 })} className="rounded-md p-1.5 text-muted hover:bg-danger/10 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
              )}
            </div>
          </fieldset>
        ))}
        {editable && rows.length < 20 && (
          <Button type="button" variant="outline" size="sm" onClick={() => setRows((all) => [...all, { fullName: '', ownershipPct: '0', nationality: merchant.country, isDirector: false }])}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.onboard.owners.add')}
          </Button>
        )}
        <p className="text-sm">
          {t('m.onboard.owners.total')} <bdi dir="ltr" className={cn('font-semibold', total > 100 && 'text-danger')}>{total}%</bdi>
        </p>
        {issues.length > 0 && (
          <Notice tone="warning">
            <ul className="list-inside list-disc">
              {issues.map((k) => (
                <li key={k}>{t(k)}</li>
              ))}
            </ul>
          </Notice>
        )}
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="flex justify-between gap-2">
          <Button type="button" variant="ghost" onClick={onBack}>
            {t('action.back')}
          </Button>
          {editable ? (
            <Button type="button" loading={busy} disabled={incomplete || issues.length > 0} onClick={() => void save()}>
              {t('m.onboard.saveContinue')}
            </Button>
          ) : (
            <Button type="button" onClick={onNext}>
              {t('action.continue')}
            </Button>
          )}
        </div>
      </div>
    </Panel>
  );
}

function DocumentsStep({ merchant, kyb, editable, onBack, onNext }: { merchant: Merchant; kyb: Kyb; editable: boolean; onBack: () => void; onNext: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const client = useQueryClient();
  const [busy, setBusy] = useState<KybDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unreadable, setUnreadable] = useState<KybDocument | null>(null);

  async function upload(docType: KybDocument, file: File) {
    setBusy(docType);
    setError(null);
    setUnreadable(null);
    try {
      const safe = file.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-80);
      const next = await merchantApi.kybDocument(merchant.id, { docType, storageKey: `kyb/${docType}/${crypto.randomUUID()}-${safe}` });
      const doc = [...next.documents].reverse().find((d) => d.docType === docType);
      if (doc && !doc.qualityOk) setUnreadable(docType);
      client.setQueryData(['m', merchant.id, 'kyb'], next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel title={t('m.onboard.step.documents')} description={t('m.onboard.documentsBody')}>
      <div className="space-y-3">
        {DOCUMENTS.map((d) => {
          const good = kyb.documents.some((x) => x.docType === d && x.qualityOk);
          const inputId = `doc-${d}`;
          return (
            <div key={d} className={cn('flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4', good ? 'border-success/40 bg-success/5' : 'border-border')}>
              <div className="flex items-start gap-3">
                {good ? <CheckCircle2 className="mt-0.5 h-5 w-5 text-success" aria-hidden /> : <FileUp className="mt-0.5 h-5 w-5 text-muted" aria-hidden />}
                <div>
                  <p className="font-medium">{t(`m.onboard.doc.${d}` as MessageKey)}</p>
                  <p className="text-sm text-muted">{good ? t('m.onboard.doc.received') : t(`m.onboard.doc.${d}Hint` as MessageKey)}</p>
                  {unreadable === d && (
                    <p className="mt-1 flex items-center gap-1.5 text-sm text-danger" role="alert">
                      <CircleAlert className="h-4 w-4" aria-hidden />
                      {t('m.onboard.doc.unreadable')}
                    </p>
                  )}
                </div>
              </div>
              {editable && (
                <div>
                  <input
                    id={inputId}
                    type="file"
                    accept="application/pdf,image/png,image/jpeg"
                    className="sr-only"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) void upload(d, file);
                    }}
                  />
                  <label
                    htmlFor={inputId}
                    className={cn(
                      'inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-border px-3 text-sm font-semibold transition-colors hover:bg-surface-2 focus-within:ring-2 focus-within:ring-primary',
                      busy === d && 'pointer-events-none opacity-60',
                    )}
                  >
                    <FileUp className="h-4 w-4" aria-hidden />
                    {busy === d ? t('m.onboard.doc.uploading') : good ? t('m.onboard.doc.replace') : t('m.onboard.doc.choose')}
                  </label>
                </div>
              )}
            </div>
          );
        })}
        <Notice tone="info">{t('m.onboard.doc.sandbox')}</Notice>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="flex justify-between gap-2">
          <Button type="button" variant="ghost" onClick={onBack}>
            {t('action.back')}
          </Button>
          <Button type="button" onClick={onNext}>
            {t('action.continue')}
          </Button>
        </div>
      </div>
    </Panel>
  );
}

function ReviewStep({ merchant, kyb, editable, onBack, onGo }: { merchant: Merchant; kyb: Kyb; editable: boolean; onBack: () => void; onGo: (step: number) => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { refresh } = useM();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const c = kyb.checklist;
  const groups: Array<{ step: number; label: string; ok: boolean; items: string[] }> = [
    { step: 0, label: t('m.onboard.step.details'), ok: c.details.length === 0, items: c.details.map((f) => t(`m.onboard.field.${f}` as MessageKey)) },
    { step: 1, label: t('m.onboard.step.owners'), ok: c.owners.length === 0, items: c.owners.length > 0 ? [t('m.onboard.owners.fix')] : [] },
    { step: 2, label: t('m.onboard.step.documents'), ok: c.documents.length === 0, items: c.documents.map((d) => t(`m.onboard.doc.${d}` as MessageKey)) },
  ];

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const next = await merchantApi.kybSubmit(merchant.id);
      client.setQueryData(['m', merchant.id, 'kyb'], next);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.onboard.step.review')} description={t('m.onboard.reviewBody')}>
      <ul className="space-y-2">
        {groups.map((g) => (
          <li key={g.step} className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border p-4">
            <div className="flex items-start gap-3">
              {g.ok ? <CheckCircle2 className="mt-0.5 h-5 w-5 text-success" aria-hidden /> : <CircleAlert className="mt-0.5 h-5 w-5 text-warning" aria-hidden />}
              <div>
                <p className="font-medium">{g.label}</p>
                <p className="text-sm text-muted">{g.ok ? t('m.onboard.complete') : t('m.onboard.missing', { items: g.items.join(t('m.common.sep')) })}</p>
              </div>
            </div>
            {!g.ok && (
              <Button size="sm" variant="outline" onClick={() => onGo(g.step)}>
                {t('m.onboard.fix')}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {error && <Notice tone="danger" className="mt-4">{error}</Notice>}
      <div className="mt-6 flex justify-between gap-2">
        <Button type="button" variant="ghost" onClick={onBack}>
          {t('action.back')}
        </Button>
        {editable && (
          <Button type="button" loading={busy} disabled={!c.complete} onClick={() => void submit()}>
            <BadgeCheck className="h-4 w-4" aria-hidden />
            {t('m.onboard.submit')}
          </Button>
        )}
      </div>
    </Panel>
  );
}

function KybStatus({ kyb, merchant }: { kyb: Kyb; merchant: Merchant }) {
  const t = useT();
  const icon = kyb.status === 'approved' ? BadgeCheck : kyb.status === 'in_review' ? Hourglass : CircleAlert;
  const Icon = icon;
  return (
    <Panel>
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <span className={cn('grid h-14 w-14 place-items-center rounded-full', kyb.status === 'approved' ? 'bg-success/12 text-success' : kyb.status === 'in_review' ? 'bg-warning/12 text-warning' : 'bg-danger/10 text-danger')}>
          <Icon className="h-7 w-7" aria-hidden />
        </span>
        <StatusBadge status={kyb.status} />
        <h2 className="font-display text-xl font-bold">{t(`m.onboard.status.${kyb.status}` as MessageKey)}</h2>
        <p className="max-w-md text-sm text-muted">{t(`m.onboard.status.${kyb.status}Body` as MessageKey, { name: merchant.displayName })}</p>
        {kyb.reason && (
          <p className="max-w-md text-sm">
            <bdi>{kyb.reason}</bdi>
          </p>
        )}
        <dl className="mt-2 grid gap-1 text-sm text-muted">
          {kyb.submittedAt && (
            <div className="flex gap-2">
              <dt>{t('m.onboard.submitted')}</dt>
              <dd>
                <DateText iso={kyb.submittedAt} time />
              </dd>
            </div>
          )}
          {kyb.decidedAt && (
            <div className="flex gap-2">
              <dt>{t('m.onboard.decided')}</dt>
              <dd>
                <DateText iso={kyb.decidedAt} time />
              </dd>
            </div>
          )}
        </dl>
        {kyb.status === 'in_review' && (
          <p className="flex items-center gap-1.5 text-xs text-muted">
            <Mail className="h-3.5 w-3.5" aria-hidden />
            {t('m.onboard.weWillTell')}
          </p>
        )}
      </div>
    </Panel>
  );
}
