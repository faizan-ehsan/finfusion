'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Coins, PiggyBank, Plus, Sparkles } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { PocketCard } from '@/components/savings/pocket-card';
import {
  usePockets,
  useRemoveSavingsRule,
  useSavingsRules,
  useSetSavingsRule,
} from '@/lib/use-payments-ii';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/savings` — pockets, goals and the rules that feed them (web screen 54).
 *
 * ## Round-up is presented as a habit, not a setting
 *
 * The service rounds a payment up to the nearest `roundTo` and moves the
 * difference into a pocket, keyed `roundup:<paymentId>` so a replayed payment
 * event cannot save twice. What makes it work as a product is that it is
 * invisible in daily use — so the toggle explains *what will happen to their
 * money* rather than naming the feature and leaving them to infer it.
 *
 * ## Every rule names its pocket
 *
 * A round-up rule with no destination is not a rule. The service requires
 * `pocketId`, and this screen only offers the toggle once at least one pocket
 * exists — which is why the empty state leads to creating a pocket rather than
 * to a settings panel that cannot yet do anything.
 */
export default function SavingsPage() {
  const t = useT();
  const { pockets, isLoading, error, refetch } = usePockets();
  const { rules } = useSavingsRules();
  const setRule = useSetSavingsRule();
  const removeRule = useRemoveSavingsRule();

  const open = (pockets ?? []).filter((p) => p.status !== 'closed');
  const roundUp = (rules ?? []).find((r) => r.kind === 'round_up');
  const autoSave = (rules ?? []).find((r) => r.kind === 'auto_save');
  const firstPocket = open[0] ?? null;

  const [autoAmount, setAutoAmount] = useState('');
  const [cadence, setCadence] = useState<'daily' | 'weekly' | 'monthly'>('monthly');

  const toggleRoundUp = (on: boolean) => {
    if (!firstPocket) return;
    if (!on && roundUp) {
      removeRule.mutate(roundUp.id);
      return;
    }
    setRule.mutate({
      pocketId: roundUp?.pocketId ?? firstPocket.id,
      kind: 'round_up',
      enabled: true,
      roundTo: '100',
    });
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('savings.title')} />

      <div className="mb-5 flex flex-wrap gap-2">
        <Link href="/savings/new">
          <Button size="sm">
            <Plus className="h-4 w-4" aria-hidden /> {t('savings.newPocket')}
          </Button>
        </Link>
        <Link href="/savings/new?kind=term">
          <Button variant="outline" size="sm">
            <Coins className="h-4 w-4" aria-hidden /> {t('savings.openTerm')}
          </Button>
        </Link>
      </div>

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={3} />}

      {pockets?.length === 0 && (
        <EmptyState
          icon={PiggyBank}
          title={t('savings.none')}
          body={t('savings.noneBody')}
        />
      )}

      {open.length > 0 && (
        <>
          {/* Round-up, offered only once there is somewhere to put the money. */}
          <section
            className={cn(
              'mb-5 rounded-xl border p-4 transition-colors',
              roundUp?.enabled
                ? 'border-primary/40 bg-primary/5'
                : 'border-border bg-surface',
            )}
          >
            <label className="flex cursor-pointer items-start justify-between gap-3">
              <span className="min-w-0">
                <span className="flex items-center gap-2 text-sm font-semibold text-text">
                  <Sparkles className="h-4 w-4 text-accent" aria-hidden /> {t('savings.roundUp')}
                </span>
                <span className="mt-1 block text-xs text-muted">
                  Every payment rounds up to the nearest 100, and the difference goes into{' '}
                  {(open.find((p) => p.id === roundUp?.pocketId) ?? firstPocket).name}. Spend 340,
                  save 60.
                </span>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={Boolean(roundUp?.enabled)}
                onChange={(e) => toggleRoundUp(e.target.checked)}
                disabled={setRule.isPending || removeRule.isPending}
                aria-label={t('savings.roundUp')}
                className="mt-0.5 size-5 shrink-0 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
              />
            </label>
          </section>

          {/*
            Auto-save, which screen 54 names beside the round-up toggle.
            Round-up saves what a payment rounds up to; auto-save moves a set
            amount on a cadence. They are separate `kind`s on the service and
            separate habits — someone can want one without the other, so they are
            two controls rather than one with a mode switch.
          */}
          <section
            className={cn(
              'mb-5 rounded-xl border p-4 transition-colors',
              autoSave?.enabled ? 'border-primary/40 bg-primary/5' : 'border-border bg-surface',
            )}
          >
            <label className="flex cursor-pointer items-start justify-between gap-3">
              <span className="min-w-0">
                <span className="flex items-center gap-2 text-sm font-semibold text-text">
                  <PiggyBank className="h-4 w-4 text-primary" aria-hidden />
                  {t('savings.autoSave')}
                </span>
                <span className="mt-1 block text-xs text-muted">
                  {t('savings.autoSaveHint', {
                    pocket: (open.find((p) => p.id === autoSave?.pocketId) ?? firstPocket).name,
                  })}
                </span>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={Boolean(autoSave?.enabled)}
                onChange={(e) => {
                  if (!firstPocket) return;
                  if (!e.target.checked && autoSave) {
                    removeRule.mutate(autoSave.id);
                    return;
                  }
                  setRule.mutate({
                    pocketId: autoSave?.pocketId ?? firstPocket.id,
                    kind: 'auto_save',
                    enabled: true,
                    amount: autoAmount || '500.00',
                    cadence,
                  });
                }}
                disabled={setRule.isPending || removeRule.isPending}
                aria-label={t('savings.autoSave')}
                className="mt-0.5 size-5 shrink-0 rounded border-border text-primary focus:ring-2 focus:ring-primary/30"
              />
            </label>

            {autoSave?.enabled && (
              <div className="mt-3 flex flex-wrap items-end gap-3 border-t border-border pt-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text">
                    {t('savings.autoSaveAmount')}
                  </span>
                  <input
                    inputMode="decimal"
                    value={autoAmount || (autoSave.amount ?? '')}
                    onChange={(e) => setAutoAmount(e.target.value)}
                    onBlur={() => {
                      if (autoAmount) {
                        setRule.mutate({
                          pocketId: autoSave.pocketId,
                          kind: 'auto_save',
                          enabled: true,
                          amount: autoAmount,
                          cadence,
                        });
                      }
                    }}
                    className="w-32 rounded-lg border border-border bg-surface px-3 py-2 text-sm tabular-nums text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </label>

                <div className="flex gap-2">
                  {(['daily', 'weekly', 'monthly'] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => {
                        setCadence(c);
                        setRule.mutate({
                          pocketId: autoSave.pocketId,
                          kind: 'auto_save',
                          enabled: true,
                          amount: autoAmount || autoSave.amount || '500.00',
                          cadence: c,
                        });
                      }}
                      aria-pressed={cadence === c}
                      className={cn(
                        'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                        'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                        cadence === c
                          ? 'border-primary bg-primary text-primary-fg'
                          : 'border-border bg-surface text-text hover:bg-surface-2',
                      )}
                    >
                      {t(
                        c === 'daily'
                          ? 'savings.cadenceDaily'
                          : c === 'weekly'
                            ? 'savings.cadenceWeekly'
                            : 'savings.cadenceMonthly',
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>

          <ul className="grid gap-3 sm:grid-cols-2">
            {open.map((p, i) => (
              <li key={p.id}>
                <PocketCard pocket={p} href={`/savings/${p.id}`} index={i} />
              </li>
            ))}
          </ul>
        </>
      )}

      {/* Closed pockets are kept, greyed, below — a closed goal is a thing
          somebody achieved, and deleting it from the screen deletes the
          evidence. */}
      {pockets && pockets.some((p) => p.status === 'closed') && (
        <section className="mt-8">
          <h2 className="mb-3 text-sm font-semibold text-muted">{t('savings.closed')}</h2>
          <ul className="grid gap-3 sm:grid-cols-2">
            {pockets
              .filter((p) => p.status === 'closed')
              .map((p, i) => (
                <li key={p.id}>
                  <PocketCard pocket={p} href={`/savings/${p.id}`} index={i} />
                </li>
              ))}
          </ul>
        </section>
      )}
    </div>
  );
}
