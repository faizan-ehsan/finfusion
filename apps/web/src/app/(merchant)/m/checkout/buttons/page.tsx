'use client';

import { useState } from 'react';
import { MousePointerClick, Plus } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type ButtonLabel, type PayButton } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState } from '@/components/pay/shared';
import { CodeBlock, LoadMore, Money, Notice, Panel, PortalPage, SelectField, StatusBadge, Switch, TextArea, usePaged, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #11 — pay buttons for the JS SDK: build one (label, a fixed price or a
 * range the customer chooses in, the sites allowed to show it, its look), see
 * it as customers will, and copy the one-line embed.
 *
 * The preview draws the button with the SDK's own colours and shapes rather
 * than loading the SDK: the real button only answers on the origins the
 * merchant allowed, and this portal is not one of them — which is the rule
 * working, not a bug to work around.
 */

const LABELS: ButtonLabel[] = ['pay', 'buy', 'donate', 'checkout', 'book'];
const COLOURS = ['brand', 'black', 'white', 'blue'] as const;
const SHAPES = ['rect', 'pill'] as const;
const SIZES = ['small', 'medium', 'large'] as const;
const AMOUNT = /^\d{1,9}(\.\d{1,2})?$/;

function ButtonPreview({ label, amount, asset, style, test }: { label: ButtonLabel; amount: string; asset: string; style: { color: string; shape: string; size: string }; test: boolean }) {
  const t = useT();
  const colour = {
    brand: 'bg-[#0B57D0] text-white',
    black: 'bg-[#111827] text-white',
    white: 'border border-[#6B7280] bg-white text-[#111827]',
    blue: 'bg-[#1D4ED8] text-white',
  }[style.color] ?? 'bg-[#0B57D0] text-white';
  const size = { small: 'h-9 px-3.5 text-sm', medium: 'h-11 px-4 text-[15px]', large: 'h-[52px] px-5 text-[17px]' }[style.size] ?? 'h-11 px-4';
  return (
    <div className="flex flex-col items-start gap-1.5">
      <span className={cn('inline-flex items-center gap-2 font-semibold', colour, size, style.shape === 'pill' ? 'rounded-full' : 'rounded-lg')}>
        <span className="grid h-[18px] w-[18px] place-items-center rounded-[5px] bg-current/20 text-[11px] font-black" aria-hidden>
          F
        </span>
        {t(`m.buttons.sdkLabel.${label}` as MessageKey)}
        {amount && (
          <bdi dir="ltr" className="font-bold">
            · {amount} {asset}
          </bdi>
        )}
      </span>
      {test && <span className="rounded-full bg-[#FEF3C7] px-2 py-0.5 text-xs font-semibold text-[#78350F]">{t('m.buttons.testBadge')}</span>}
    </div>
  );
}

export default function ButtonsPage() {
  const t = useT();
  const { id, mode, can, merchant } = useM();
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const list = usePaged<PayButton>((cursor) => merchantApi.buttons(id!, mode, { limit: 20, cursor }), [id, mode]);
  if (!merchant) return null;

  return (
    <PortalPage
      title={t('m.buttons.title')}
      description={t('m.buttons.subtitle')}
      perm="merchant:read"
      actions={
        can('checkout:manage') &&
        !creating && (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.buttons.new')}
          </Button>
        )
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {creating && (
        <Builder
          asset={merchant.defaultAsset}
          onCancel={() => setCreating(false)}
          onCreated={(b) => {
            setCreating(false);
            setNotice(t('m.buttons.created', { name: b.name }));
            void list.reload();
          }}
        />
      )}
      {list.rows && list.rows.length === 0 && !creating ? (
        <EmptyState icon={MousePointerClick} title={t('m.buttons.none')} body={t('m.buttons.noneBody')} />
      ) : (
        <div className="space-y-4">
          {(list.rows ?? []).map((b) => (
            <ButtonCard key={b.id} button={b} onChanged={() => void list.reload()} />
          ))}
        </div>
      )}
      <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
    </PortalPage>
  );
}

function ButtonCard({ button: b, onChanged }: { button: PayButton; onChanged: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode, can } = useM();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const price = b.amount ? <Money value={b.amount} asset={b.asset} strong /> : <span>{t('m.buttons.range', { min: b.minAmount ?? '—', max: b.maxAmount ?? '—', asset: b.asset })}</span>;

  async function toggle(active: boolean) {
    setBusy(true);
    setError(null);
    try {
      await merchantApi.updateButton(id!, mode, b.id, { active });
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title={b.name}
      description={
        <>
          {price} · {b.allowedOrigins.length > 0 ? t('m.buttons.origins', { list: b.allowedOrigins.join(t('m.common.sep')) }) : t('m.buttons.anyOrigin')}
        </>
      }
      actions={<StatusBadge status={b.active ? 'active' : 'inactive'} />}
    >
      <div className="grid gap-5 lg:grid-cols-[16rem_1fr]">
        <div className="rounded-xl border border-dashed border-border bg-bg p-4">
          <p className="mb-3 text-xs font-medium uppercase tracking-wider text-muted">{t('m.buttons.preview')}</p>
          <ButtonPreview label={b.label} amount={b.amount ?? ''} asset={b.asset} style={{ color: b.style.color ?? 'brand', shape: b.style.shape ?? 'rect', size: b.style.size ?? 'medium' }} test={b.mode === 'test'} />
        </div>
        <div className="space-y-3">
          <CodeBlock label={t('m.buttons.embed')} code={b.embed} />
          <p className="text-xs text-muted">{t('m.buttons.embedHint')}</p>
          {can('checkout:manage') && <Switch checked={b.active} onChange={(v) => void toggle(v)} disabled={busy} label={t('m.buttons.activeLabel')} description={t('m.buttons.activeHint')} />}
          {error && <Notice tone="danger">{error}</Notice>}
        </div>
      </div>
    </Panel>
  );
}

function Builder({ asset, onCancel, onCreated }: { asset: string; onCancel: () => void; onCreated: (b: PayButton) => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const [name, setName] = useState('');
  const [label, setLabel] = useState<ButtonLabel>('pay');
  const [pricing, setPricing] = useState<'fixed' | 'range'>('fixed');
  const [amount, setAmount] = useState('');
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  const [description, setDescription] = useState('');
  const [origins, setOrigins] = useState('');
  const [successUrl, setSuccessUrl] = useState('');
  const [style, setStyle] = useState({ color: 'brand', shape: 'rect', size: 'medium' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bad = (v: string) => v !== '' && !AMOUNT.test(v);
  const originList = origins
    .split(/[\s,]+/)
    .map((o) => o.trim())
    .filter(Boolean);
  const invalid =
    name.trim().length < 1 ||
    (pricing === 'fixed' ? amount === '' || bad(amount) : bad(min) || bad(max) || (min !== '' && max !== '' && Number(max) < Number(min)));

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      const b = await merchantApi.createButton(id!, mode, {
        name: name.trim(),
        label,
        description: description.trim() || undefined,
        asset,
        ...(pricing === 'fixed' ? { amount } : { minAmount: min || undefined, maxAmount: max || undefined }),
        allowedOrigins: originList,
        style,
        successUrl: successUrl.trim() || undefined,
      });
      onCreated(b);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t('m.buttons.new')} description={t('m.buttons.newBody')}>
      <form onSubmit={(e) => void create(e)} className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('m.buttons.name')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required hint={t('m.buttons.nameHint')} />
            <SelectField label={t('m.buttons.label')} value={label} onChange={(e) => setLabel(e.target.value as ButtonLabel)} options={LABELS.map((l) => ({ value: l, label: t(`m.buttons.sdkLabel.${l}` as MessageKey) }))} />
          </div>
          <fieldset>
            <legend className="mb-2 text-sm font-medium">{t('m.buttons.pricing')}</legend>
            <div className="flex flex-wrap gap-2">
              {(['fixed', 'range'] as const).map((p) => (
                <label key={p} className={cn('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm', pricing === p ? 'border-primary bg-primary/5' : 'border-border')}>
                  <input type="radio" name="pricing" className="accent-[var(--color-primary)]" checked={pricing === p} onChange={() => setPricing(p)} />
                  {t(`m.buttons.pricing.${p}` as MessageKey)}
                </label>
              ))}
            </div>
          </fieldset>
          {pricing === 'fixed' ? (
            <Field label={t('m.checkout.amount', { asset })} inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value.trim())} error={bad(amount) ? t('m.refund.malformed') : null} />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('m.buttons.min', { asset })} inputMode="decimal" dir="ltr" value={min} onChange={(e) => setMin(e.target.value.trim())} error={bad(min) ? t('m.refund.malformed') : null} hint={t('m.common.optional')} />
              <Field label={t('m.buttons.max', { asset })} inputMode="decimal" dir="ltr" value={max} onChange={(e) => setMax(e.target.value.trim())} error={bad(max) ? t('m.refund.malformed') : min !== '' && max !== '' && Number(max) < Number(min) ? t('m.buttons.maxBelowMin') : null} hint={t('m.common.optional')} />
            </div>
          )}
          <TextArea label={t('m.common.description')} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} rows={2} hint={t('m.buttons.descriptionHint')} />
          <TextArea label={t('m.buttons.allowed')} dir="ltr" value={origins} onChange={(e) => setOrigins(e.target.value)} rows={2} placeholder="https://shop.example" hint={mode === 'live' ? t('m.buttons.allowedHintLive') : t('m.buttons.allowedHint')} />
          <Field label={t('m.checkout.successUrl')} type="url" dir="ltr" value={successUrl} onChange={(e) => setSuccessUrl(e.target.value)} placeholder="https://" hint={t('m.buttons.successHint')} />
          <div className="grid gap-4 sm:grid-cols-3">
            <SelectField label={t('m.buttons.colour')} value={style.color} onChange={(e) => setStyle((s) => ({ ...s, color: e.target.value }))} options={COLOURS.map((c) => ({ value: c, label: t(`m.buttons.colour.${c}` as MessageKey) }))} />
            <SelectField label={t('m.buttons.shape')} value={style.shape} onChange={(e) => setStyle((s) => ({ ...s, shape: e.target.value }))} options={SHAPES.map((c) => ({ value: c, label: t(`m.buttons.shape.${c}` as MessageKey) }))} />
            <SelectField label={t('m.buttons.size')} value={style.size} onChange={(e) => setStyle((s) => ({ ...s, size: e.target.value }))} options={SIZES.map((c) => ({ value: c, label: t(`m.buttons.size.${c}` as MessageKey) }))} />
          </div>
          {error && <Notice tone="danger">{error}</Notice>}
          <div className="flex gap-2">
            <Button type="submit" loading={busy} disabled={invalid}>
              {t('m.buttons.create')}
            </Button>
            <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
          </div>
        </div>
        <div className="space-y-2">
          <p className="text-sm font-medium">{t('m.buttons.preview')}</p>
          <div className="rounded-xl border border-dashed border-border bg-bg p-5">
            <ButtonPreview label={label} amount={pricing === 'fixed' ? amount : ''} asset={asset} style={style} test={mode === 'test'} />
          </div>
          <p className="text-xs text-muted">{t('m.buttons.previewHint')}</p>
        </div>
      </form>
    </Panel>
  );
}
