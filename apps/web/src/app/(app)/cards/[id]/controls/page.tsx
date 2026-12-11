'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Ban, Banknote, Globe2, KeyRound, Nfc, Plus, ShoppingBag, Store, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { OtpInput } from '@/components/ui/otp-input';
import { ErrorState, RowSkeleton } from '@/components/pay/shared';
import { ControlToggle, LimitSlider } from '@/components/cards/card-controls';
import { useCard, useSetControls, useSetLimits, useSetPin, useSimMerchants } from '@/lib/use-cards';
import { StepUpDialog } from '@/components/step-up-dialog';
import type { CardControls, LimitWindow } from '@/lib/cards';
import { useT } from '@/lib/i18n';

/**
 * `/cards/[id]/controls` — controls, limits and PIN (web screen 51).
 *
 * ## Toggles save immediately; limits save on a button
 *
 * Not an inconsistency. A toggle is a single, reversible, instantly
 * understandable change — making someone flip it and then press Save is two
 * actions for one decision. A limit is a *number being typed*, and saving on
 * every keystroke would write "5", then "50", then "500", briefly setting a cap
 * far below what the user meant while a purchase might be in flight.
 *
 * ## Save sends the whole set, merchant-type limits included (P5.11)
 *
 * `PUT /limits` *replaces* the card's limits. This screen used to send only the
 * daily and monthly caps it had fields for — so saving them silently deleted
 * every per-merchant-type limit on the card, a data loss nobody could see
 * because nothing here showed those limits in the first place. P05 asks for
 * "limits per day/month/MCC"; the MCC half now has an editor, and the save
 * always carries all three kinds.
 */
export default function CardControlsPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const { detail, isLoading, error, refetch } = useCard(id);
  const setControls = useSetControls(id);
  const setLimits = useSetLimits(id);
  const setPin = useSetPin(id);

  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const [mccLimits, setMccLimits] = useState<Array<{ mcc: string; window: LimitWindow; amount: string }>>([]);
  const { merchants } = useSimMerchants();
  const [pin, setPin4] = useState('');
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  // Seeded from the server once loaded. `detail` is the source of truth; these
  // are the in-flight edit.
  useEffect(() => {
    if (!detail) return;
    setDaily(detail.limits.find((l) => l.window === 'daily' && l.mcc === null)?.amount ?? '');
    setMonthly(detail.limits.find((l) => l.window === 'monthly' && l.mcc === null)?.amount ?? '');
    setMccLimits(
      detail.limits
        .filter((l) => l.mcc !== null)
        .map((l) => ({ mcc: l.mcc as string, window: l.window, amount: l.amount })),
    );
  }, [detail]);

  if (isLoading) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <RowSkeleton rows={4} />
      </div>
    );
  }
  if (error || !detail) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <ErrorState message={error ?? t('p.x.cardNotFound')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const { card, controls, usage } = detail;

  // One entry per merchant type the sandbox knows, labelled by category.
  const categories = Array.from(
    new Map((merchants ?? []).map((m) => [m.mcc, m.category] as const)).entries(),
  ).map(([mcc, category]) => ({ mcc, label: `${category[0].toUpperCase()}${category.slice(1)} · ${mcc}` }));
  const labelFor = (mcc: string) => categories.find((c) => c.mcc === mcc)?.label ?? mcc;
  const toggleBlocked = (mcc: string) => {
    const next = controls.blockedMccs.includes(mcc)
      ? controls.blockedMccs.filter((m) => m !== mcc)
      : [...controls.blockedMccs, mcc];
    setControls.mutate({ blockedMccs: next });
  };
  const toggle = (key: keyof CardControls) => (next: boolean) =>
    setControls.mutate({ [key]: next });

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('cards.controlsTitle')} back={`/cards/${id}`} />

      <section className="space-y-3" aria-label={t('cards.controls')}>
        <ControlToggle
          icon={ShoppingBag}
          label={t('cards.channelOnline')}
          description={t('cards.channelOnlineBody')}
          checked={controls.online}
          onChange={toggle('online')}
          disabled={setControls.isPending}
        />
        <ControlToggle
          icon={Store}
          label={t('cards.channelPos')}
          description={t('cards.channelPosBody')}
          checked={controls.pos}
          onChange={toggle('pos')}
          disabled={setControls.isPending}
        />
        <ControlToggle
          icon={Banknote}
          label={t('cards.channelAtm')}
          description={t('cards.channelAtmBody')}
          checked={controls.atm}
          onChange={toggle('atm')}
          disabled={setControls.isPending}
        />
        <ControlToggle
          icon={Nfc}
          label={t('cards.channelContactless')}
          description={t('cards.channelContactlessBody')}
          checked={controls.contactless}
          onChange={toggle('contactless')}
          disabled={setControls.isPending}
        />
        <ControlToggle
          icon={Globe2}
          label={t('cards.channelInternational')}
          description={t('cards.channelInternationalBody')}
          checked={controls.international}
          onChange={toggle('international')}
          disabled={setControls.isPending}
        />
      </section>

      <section className="mt-8 space-y-3" aria-label={t('cards.limits')}>
        <h2 className="text-sm font-bold tracking-[0.12em] text-muted">
          {t('cards.limits').toUpperCase()}
        </h2>

        <LimitSlider
          label={t('cards.limitDaily')}
          hint={t('cards.limitDailyHint')}
          asset={card.asset}
          value={daily}
          onChange={setDaily}
          max={5000}
          spent={usage.dailySpent}
        />
        <LimitSlider
          label={t('cards.limitMonthly')}
          hint={t('cards.limitMonthlyHint')}
          asset={card.asset}
          value={monthly}
          onChange={setMonthly}
          max={50000}
          spent={usage.monthlySpent}
        />

        {/* --- Per merchant type ------------------------------------------- */}
        <div className="rounded-xl border border-border bg-surface p-4">
          <h3 className="text-sm font-semibold text-text">{t('cards.mccLimits')}</h3>
          <p className="mt-0.5 text-xs text-muted">{t('cards.mccLimitsBody')}</p>

          {mccLimits.length === 0 && <p className="mt-3 text-sm text-muted">{t('cards.mccNone')}</p>}

          <ul className="mt-3 space-y-2">
            {mccLimits.map((row, i) => (
              <li key={i} className="grid grid-cols-[1fr_auto_7rem_auto] items-end gap-2">
                <label className="block min-w-0">
                  <span className="mb-1 block text-xs text-muted">{t('cards.mccCategory')}</span>
                  <select
                    value={row.mcc}
                    onChange={(e) =>
                      setMccLimits((all) => all.map((r, j) => (j === i ? { ...r, mcc: e.target.value } : r)))
                    }
                    className="w-full rounded-lg border border-border bg-surface px-2 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    {categories.map((c) => (
                      <option key={c.mcc} value={c.mcc}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-muted">{t('cards.mccWindow')}</span>
                  <select
                    value={row.window}
                    onChange={(e) =>
                      setMccLimits((all) =>
                        all.map((r, j) => (j === i ? { ...r, window: e.target.value as LimitWindow } : r)),
                      )
                    }
                    className="rounded-lg border border-border bg-surface px-2 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <option value="daily">{t('cards.windowDaily')}</option>
                    <option value="monthly">{t('cards.windowMonthly')}</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs text-muted">{t('cards.amount')}</span>
                  <input
                    inputMode="decimal"
                    value={row.amount}
                    aria-label={`${t('cards.amount')} — ${labelFor(row.mcc)}`}
                    onChange={(e) =>
                      setMccLimits((all) =>
                        all.map((r, j) => (j === i ? { ...r, amount: e.target.value.replace(/[^0-9.]/g, '') } : r)),
                      )
                    }
                    className="w-full rounded-lg border border-border bg-surface px-2 py-2 text-end font-mono text-sm tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  />
                </label>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`${t('cards.mccRemove')} — ${labelFor(row.mcc)}`}
                  onClick={() => setMccLimits((all) => all.filter((_, j) => j !== i))}
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>

          <Button
            className="mt-3"
            variant="outline"
            size="sm"
            disabled={categories.length === 0}
            onClick={() =>
              setMccLimits((all) => [...all, { mcc: categories[0]?.mcc ?? '5411', window: 'monthly', amount: '' }])
            }
          >
            <Plus className="h-4 w-4" aria-hidden /> {t('cards.mccAdd')}
          </Button>
        </div>

        {setLimits.error && <ErrorState message={setLimits.error.message} />}

        <Button
          loading={setLimits.isPending}
          onClick={() => {
            // An empty field means "no limit", which is a removal rather than a
            // zero — a zero cap would decline every purchase.
            const next = [
              ...(daily.trim() ? [{ window: 'daily' as const, amount: daily.trim() }] : []),
              ...(monthly.trim() ? [{ window: 'monthly' as const, amount: monthly.trim() }] : []),
              // The whole set, every time — see the note at the top.
              ...mccLimits
                .filter((r) => r.amount.trim())
                .map((r) => ({ window: r.window, mcc: r.mcc, amount: r.amount.trim() })),
            ];
            setLimits.mutate(next, { onSuccess: () => flash(setSaved, t('cards.limitsSaved')) });
          }}
        >
          {t('action.save')}
        </Button>
      </section>

      {/* --- Blocked merchant types ------------------------------------------ */}
      <section className="mt-8" aria-labelledby="blocked-heading">
        <h2 id="blocked-heading" className="text-sm font-bold tracking-[0.12em] text-muted">
          {t('cards.blockedMccs').toUpperCase()}
        </h2>
        <p className="mt-1 text-sm text-muted">{t('cards.blockedMccsBody')}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {categories.map((c) => {
            const blocked = controls.blockedMccs.includes(c.mcc);
            return (
              <button
                key={c.mcc}
                type="button"
                aria-pressed={blocked}
                disabled={setControls.isPending}
                onClick={() => toggleBlocked(c.mcc)}
                className={
                  blocked
                    ? 'inline-flex items-center gap-1.5 rounded-full border border-danger/40 bg-danger/10 px-3 py-1.5 text-xs font-semibold text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-primary'
                    : 'inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs text-text hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary'
                }
              >
                {blocked && <Ban className="h-3.5 w-3.5" aria-hidden />}
                {c.label}
              </button>
            );
          })}
        </div>
      </section>

      <section className="mt-8" aria-label={t('cards.pin')}>
        <h2 className="text-sm font-bold tracking-[0.12em] text-muted">{t('cards.pin').toUpperCase()}</h2>
        <p className="mt-1 text-sm text-muted">{t('cards.pinHint')}</p>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <OtpInput length={4} value={pin} onChange={setPin4} error={Boolean(setPin.error)} />
          <Button
            variant="outline"
            loading={setPin.isPending}
            disabled={pin.length !== 4}
            onClick={() =>
              setPin.mutate(pin, {
                onSuccess: () => {
                  setPin4('');
                  flash(setSaved, t('cards.pinSaved'));
                },
                onError: (e) => {
                  if (/step[_ -]?up/i.test(e.message)) setStepUpOpen(true);
                },
              })
            }
          >
            <KeyRound className="h-4 w-4" aria-hidden />
            {card.hasPin ? t('cards.pinSet') : t('cards.pinUnset')}
          </Button>
        </div>

        {setPin.error && !stepUpOpen && <ErrorState message={setPin.error.message} />}
      </section>

      {/* One live region for both saves, so a screen reader hears the outcome
          without the page growing two competing announcements. */}
      <p aria-live="polite" className="mt-6 text-sm text-success">
        {saved ?? ''}
      </p>

      {stepUpOpen && (
        <StepUpDialog
          reason={t('cards.pinStepUp', { last4: card.last4 })}
          onCancel={() => setStepUpOpen(false)}
          onVerified={() => setStepUpOpen(false)}
        />
      )}
    </div>
  );
}

function flash(set: (v: string | null) => void, message: string) {
  set(message);
  setTimeout(() => set(null), 2500);
}
