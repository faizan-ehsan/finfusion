'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Lock, Smartphone, Sparkles } from 'lucide-react';
import type { CreditCard } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ErrorState } from '@/components/pay/shared';
import { CardArt } from '@/components/cards/card-art';
import { RevealField, formatPan } from '@/components/cards/card-controls';
import { useCreateCard, useSimMerchants } from '@/lib/use-cards';
import { CARD_ART, expiryLabel, type CardType, type IssuedCard } from '@/lib/cards';
import { useWallets } from '@/lib/money';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';

const TYPES: Array<{ value: CardType; icon: typeof CreditCard }> = [
  { value: 'virtual', icon: Sparkles },
  { value: 'disposable', icon: Lock },
  { value: 'physical', icon: Smartphone },
];

/**
 * `/cards/new` — create a card (web screen 49).
 *
 * ## The secrets are shown once, on this screen, and never cached
 *
 * `createCard` returns the PAN and CVV in its response. They live in component
 * state for exactly as long as this screen does — no query cache, no store, no
 * URL. Navigating away loses them, which is correct: the card can be revealed
 * again from its detail screen behind a security check, and a number that
 * survived navigation would survive a screenshot too.
 */
export default function NewCardPage() {
  const t = useT();
  const router = useRouter();
  const create = useCreateCard();
  const { merchants } = useSimMerchants();
  const { wallets } = useWallets();

  const [type, setType] = useState<CardType>('virtual');
  const [asset, setAsset] = useState('USD');
  const [artKey, setArtKey] = useState('graphite');
  const [label, setLabel] = useState('');
  const [merchantLock, setMerchantLock] = useState('');
  const [issued, setIssued] = useState<IssuedCard | null>(null);

  // Fiat only — the service refuses anything else, and offering a choice the
  // server will reject is a form that lies.
  const assets = (wallets ?? [])
    .filter((w) => ['USD', 'EUR', 'PKR', 'GBP', 'AED'].includes(w.asset))
    .map((w) => w.asset);
  const currencies = assets.length ? [...new Set(assets)] : ['USD'];

  if (issued) {
    return <IssuedView card={issued} onDone={() => router.push(`/cards/${issued.id}`)} />;
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('cards.newTitle')} back="/cards" />

      <fieldset className="mb-6">
        <legend className="mb-2 text-sm font-semibold text-text">{t('cards.detailTitle')}</legend>
        <div className="grid gap-3 sm:grid-cols-3">
          {TYPES.map(({ value, icon: Icon }) => {
            const selected = type === value;
            return (
              <button
                key={value}
                type="button"
                onClick={() => setType(value)}
                aria-pressed={selected}
                className={cn(
                  'rounded-lg border p-4 text-start transition-all',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  selected
                    ? 'border-primary bg-primary/5 shadow-e1'
                    : 'border-border bg-surface hover:border-primary/40',
                )}
              >
                <Icon className={cn('h-5 w-5', selected ? 'text-primary' : 'text-muted')} aria-hidden />
                <span className="mt-2 block text-sm font-semibold text-text">
                  {t(`cards.type${cap(value)}` as never)}
                </span>
                <span className="mt-0.5 block text-xs text-muted">
                  {t(`cards.type${cap(value)}Body` as never)}
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium text-text">{t('cards.currency')}</span>
          <select
            value={asset}
            onChange={(e) => setAsset(e.target.value)}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>

        <Field
          label={t('cards.label')}
          hint={t('cards.labelHint')}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          maxLength={40}
          // A placeholder is copy: it is the example the user reads before they
          // type. `scan-untranslated` flagged the hard-coded English one and was
          // right to — an Urdu form with an English example is a form that
          // half-switched language.
          placeholder={t('cards.labelExample')}
        />
      </div>

      <fieldset className="mt-6">
        <legend className="mb-2 text-sm font-medium text-text">{t('cards.design')}</legend>
        <div className="flex flex-wrap gap-3">
          {Object.entries(CARD_ART).map(([key, art]) => (
            <button
              key={key}
              type="button"
              onClick={() => setArtKey(key)}
              aria-pressed={artKey === key}
              aria-label={art.label}
              className={cn(
                'h-10 w-16 rounded-lg ring-offset-2 transition-all',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                artKey === key ? 'ring-2 ring-primary' : 'ring-1 ring-border hover:ring-primary/40',
              )}
              style={{ backgroundImage: `linear-gradient(135deg, ${art.from}, ${art.to})` }}
            />
          ))}
        </div>
      </fieldset>

      <label className="mt-6 block">
        <span className="mb-1.5 block text-sm font-medium text-text">{t('cards.lockToMerchant')}</span>
        <span className="mb-1.5 block text-xs text-muted">{t('cards.lockToMerchantHint')}</span>
        <select
          value={merchantLock}
          onChange={(e) => setMerchantLock(e.target.value)}
          className="w-full rounded-lg border border-border bg-surface px-3 py-2.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <option value="">{t('cards.noLock')}</option>
          {(merchants ?? []).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>

      {create.error && (
        <div className="mt-4">
          <ErrorState message={create.error.message} />
        </div>
      )}

      <Button
        className="mt-6"
        block
        size="lg"
        loading={create.isPending}
        onClick={() =>
          create.mutate(
            {
              type,
              asset,
              artKey,
              ...(label.trim() ? { label: label.trim() } : {}),
              ...(merchantLock ? { merchantLock } : {}),
            },
            { onSuccess: (card) => setIssued(card) },
          )
        }
      >
        {create.isPending ? t('cards.creating') : t('cards.create')}
      </Button>
    </div>
  );
}

/**
 * The one moment the secrets are on screen.
 *
 * Shown expanded rather than behind a "reveal" tap: the user asked for this
 * card a second ago, which is the strongest proof of intent they will ever
 * have, and making them tap again to see what they just created is friction
 * that buys nothing.
 */
function IssuedView({ card, onDone }: { card: IssuedCard; onDone: () => void }) {
  const t = useT();
  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('cards.created')} />
      <p className="mb-6 text-sm text-muted">{t('cards.createdBody')}</p>

      <CardArt card={card} size="lg" className="mx-auto" />

      <div className="mt-6 space-y-3">
        <RevealField label={t('cards.number')} value={formatPan(card.pan)} onReveal={() => {}} />
        <div className="grid grid-cols-2 gap-3">
          <RevealField label={t('cards.cvv')} value={card.cvv} onReveal={() => {}} />
          <RevealField
            label={t('cards.expiry')}
            value={expiryLabel(card.expMonth, card.expYear)}
            onReveal={() => {}}
          />
        </div>
      </div>

      <p className="mt-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
        {t('cards.saveDetails')}
      </p>

      <Button className="mt-6" block size="lg" onClick={onDone}>
        {t('action.done')}
      </Button>
    </div>
  );
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
