'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { HandCoins, Plus, Users, X } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { RecipientPicker } from '@/components/pay/recipient-picker';
import { SplitBillEditor, type SplitMethod } from '@/components/pay/split-bill-editor';
import { ErrorState } from '@/components/pay/shared';
import { payments, newIdempotencyKey, type ResolvedRecipient } from '@/lib/payments';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';

type Mode = 'single' | 'split';

/**
 * `/request` — ask for money, or split a bill (web screen 27).
 *
 * ## Split shares are derived, never typed
 *
 * The user enters the *total* and the server divides it. Typing per-person
 * amounts invites shares that do not sum to the bill — and the arithmetic that
 * fixes that (who absorbs the stray penny) is exactly the sort of thing that
 * should live in one tested place rather than in a form. The preview here is
 * only a preview; the server's split is authoritative.
 */
export default function RequestPage() {
  const t = useT();
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('single');
  const [people, setPeople] = useState<Array<{ handle: string; recipient: ResolvedRecipient }>>([]);
  const [picking, setPicking] = useState(true);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [includeMe, setIncludeMe] = useState(true);
  const [splitMethod, setSplitMethod] = useState<SplitMethod>('even');
  const [splitValues, setSplitValues] = useState<Record<string, string>>({});
  const [asset] = useState('USD');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A custom split must total the bill exactly. The server enforces this and
  // says so clearly, but letting the button be pressed only to bounce back is a
  // worse way to learn it than the running total the editor already shows.
  const customTotalsMatch =
    mode !== 'split' ||
    splitMethod !== 'custom' ||
    Math.abs(
      people.reduce((s, p) => s + (Number(splitValues[p.handle]) || 0), 0) - Number(amount || '0'),
    ) < 0.005;

  const valid =
    people.length > 0 &&
    /^\d+(\.\d{1,2})?$/.test(amount) &&
    Number(amount) > 0 &&
    customTotalsMatch;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const from = people.map((p) => p.handle);
      const key = newIdempotencyKey(mode);
      const created =
        mode === 'split'
          ? await payments.split(
              {
                participants: from.map((handle) => ({
                  from: handle,
                  // Only the field the chosen method actually uses. Sending an
                  // `amount` on an even split, or `shares` on a custom one,
                  // would be sending a number the server is right to ignore —
                  // and a number nobody reads is a number that goes stale.
                  ...(splitMethod === 'custom' ? { amount: splitValues[handle] || '0' } : {}),
                  ...(splitMethod === 'shares'
                    ? { shares: Number(splitValues[handle]) || 1 }
                    : {}),
                })),
                asset,
                total: amount,
                method: splitMethod,
                // `custom` carries the organiser's own share inside the typed
                // numbers already, so adding a head would double-count them.
                ...(splitMethod === 'custom' ? {} : { includeMe }),
                note: note || undefined,
              },
              key,
            )
          : await payments.request({ from, asset, amount, note: note || undefined }, key);
      router.push(`/request/${created.id}`);
    } catch (e) {
      setError(e instanceof ApiError && e.status < 500 ? e.message : t('p.req.failed'));
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.req.title')} />

      <div className="space-y-6">
        <div role="tablist" aria-label={t('p.req.modes')} className="flex gap-1 rounded-lg bg-surface-2 p-1">
          {(
            [
              { id: 'single', label: 'p.req.single', icon: HandCoins },
              { id: 'split', label: 'p.req.split', icon: Users },
            ] as const satisfies ReadonlyArray<{ id: Mode; label: MessageKey; icon: typeof Users }>
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              role="tab"
              aria-selected={mode === id}
              onClick={() => setMode(id)}
              className={cn(
                'flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-all',
                mode === id ? 'bg-bg text-text shadow-e1' : 'text-muted hover:text-text',
              )}
            >
              <Icon className="h-4 w-4" aria-hidden /> {t(label)}
            </button>
          ))}
        </div>

        {people.length > 0 && mode === 'single' && (
          <ul className="flex flex-wrap gap-2">
            {people.map((p) => (
              <li
                key={p.handle}
                className="flex items-center gap-2 rounded-full border border-border bg-surface py-1.5 pe-1.5 ps-3 text-sm"
              >
                <span className="font-medium">{p.recipient.displayName}</span>
                <button
                  onClick={() => setPeople((prev) => prev.filter((x) => x.handle !== p.handle))}
                  aria-label={t('p.req.remove', { name: p.recipient.displayName })}
                  className="rounded-full p-1 text-muted hover:bg-surface-2 hover:text-text"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </li>
            ))}
            {!picking && (
              <li>
                <button
                  onClick={() => setPicking(true)}
                  className="flex items-center gap-1.5 rounded-full border border-dashed border-border px-3 py-1.5 text-sm text-muted hover:text-text"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden /> {t('p.req.change')}
                </button>
              </li>
            )}
          </ul>
        )}

        {picking && (
          <RecipientPicker
            onPick={(recipient, handle) => {
              setPeople((prev) =>
                prev.some((p) => p.handle === handle) ? prev : [...prev, { handle, recipient }],
              );
              // A single request needs exactly one person; a split usually needs
              // more, so the picker stays open for it.
              if (mode === 'single') setPicking(false);
            }}
          />
        )}

        {people.length > 0 && (
          <>
            <div>
              <label htmlFor="req-amount" className="mb-2 block text-sm font-medium">
                {mode === 'split' ? t('p.req.total') : t('p.req.amount')}
              </label>
              <div className="relative">
                <input
                  id="req-amount"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                  placeholder="0.00"
                  dir="ltr"
                  className="h-16 w-full rounded-xl border border-border bg-bg px-4 pe-20 text-center font-display text-3xl font-bold tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                />
                <span className="pointer-events-none absolute end-5 top-1/2 -translate-y-1/2 font-semibold text-muted">
                  {asset}
                </span>
              </div>
            </div>

            {mode === 'split' && (
              <SplitBillEditor
                participants={people}
                onRemove={(handle) =>
                  setPeople((prev) => prev.filter((x) => x.handle !== handle))
                }
                total={amount}
                asset={asset}
                includeMe={includeMe}
                onIncludeMeChange={setIncludeMe}
                method={splitMethod}
                onMethodChange={setSplitMethod}
                values={splitValues}
                onValueChange={(handle, value) =>
                  setSplitValues((prev) => ({ ...prev, [handle]: value }))
                }
              />
            )}

            <div>
              <label htmlFor="req-note" className="mb-2 block text-sm font-medium">
                {t('p.req.for')} <span className="font-normal text-muted">{t('p.send.optional')}</span>
              </label>
              <input
                id="req-note"
                value={note}
                maxLength={140}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('p.req.forPh')}
                className="h-12 w-full rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              />
            </div>

            {error && <ErrorState message={error} />}

            <Button block size="lg" disabled={!valid} loading={busy} onClick={() => void submit()}>
              {mode === 'split'
                ? people.length === 1
                  ? t('p.req.askOne')
                  : t('p.req.askMany', { count: people.length })
                : t('p.req.request', { amount: amount || '0.00', asset })}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
