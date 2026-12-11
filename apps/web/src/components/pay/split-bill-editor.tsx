'use client';

import { useMemo } from 'react';
import { X } from 'lucide-react';
import { Amount } from './shared';
import { cn } from '@/lib/cn';
import type { ResolvedRecipient } from '@/lib/payments';
import { useT } from '@/lib/i18n';

export interface SplitParticipant {
  handle: string;
  recipient: ResolvedRecipient;
}

export type SplitMethod = 'even' | 'shares' | 'custom';

/**
 * `SplitBillEditor` (M03 §3) — the total, who is in, and what each owes.
 *
 * ## Three ways to divide, because bills divide three ways
 *
 * M03 §2 and screen 27 both ask for **per-person amounts**, and `split.ts` has
 * implemented `even`, `shares` and `custom` with seventeen passing tests since
 * P3.5. This editor offered only `even`, so two of the three were unreachable —
 * the server had grown a capability the product could not use.
 *
 * The original reasoning for leaving them out was sound as far as it went:
 * per-person inputs invite shares that do not add up to the bill. The answer to
 * that is not to withhold the feature, it is to make the mismatch impossible to
 * miss and impossible to submit — which is what the running total below does.
 *
 * Arithmetic stays server-side regardless. What is shown here is a *preview*;
 * `splitAmounts()` is authoritative and decides where the stray minor unit
 * lands. `even` and `shares` are previewed, never posted as numbers.
 */
export function SplitBillEditor({
  participants,
  onRemove,
  total,
  asset,
  includeMe,
  onIncludeMeChange,
  method,
  onMethodChange,
  values,
  onValueChange,
}: {
  participants: SplitParticipant[];
  onRemove: (handle: string) => void;
  total: string;
  asset: string;
  includeMe: boolean;
  onIncludeMeChange: (v: boolean) => void;
  method: SplitMethod;
  onMethodChange: (m: SplitMethod) => void;
  /** Per-handle amount (`custom`) or weight (`shares`). */
  values: Record<string, string>;
  onValueChange: (handle: string, value: string) => void;
}) {
  const t = useT();
  const preview = useMemo(() => {
    const value = Number(total || '0');
    const heads = participants.length + (includeMe ? 1 : 0);
    if (heads === 0 || value <= 0) return null;
    const each = Math.floor((value * 100) / heads) / 100;
    const remainder = Math.round((value - each * heads) * 100) / 100;
    return { each, remainder, heads };
  }, [total, participants.length, includeMe]);

  /**
   * For `custom`: what has been typed so far against the bill.
   *
   * Shown as a running difference rather than only as an error on submit,
   * because the person is doing arithmetic while they type and the useful moment
   * to say "you are 5.00 short" is then, not after they press the button.
   */
  const typed = useMemo(() => {
    if (method !== 'custom') return null;
    const sum = participants.reduce((s, p) => s + (Number(values[p.handle]) || 0), 0);
    const bill = Number(total || '0');
    return { sum, bill, diff: Math.round((bill - sum) * 100) / 100 };
  }, [method, participants, values, total]);

  /** For `shares`: what each weight works out to, so the weights mean something. */
  const weighted = useMemo(() => {
    if (method !== 'shares') return null;
    const bill = Number(total || '0');
    const own = includeMe ? 1 : 0;
    const totalWeight =
      participants.reduce((s, p) => s + (Number(values[p.handle]) || 1), 0) + own;
    if (totalWeight <= 0 || bill <= 0) return null;
    return { unit: bill / totalWeight };
  }, [method, participants, values, total, includeMe]);

  return (
    <div className="space-y-4">
      {participants.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {participants.map((p) => (
            <li
              key={p.handle}
              className="flex items-center gap-2 rounded-full border border-border bg-surface py-1.5 pe-1.5 ps-3 text-sm"
            >
              <span className="font-medium">{p.recipient.displayName}</span>
              <button
                type="button"
                onClick={() => onRemove(p.handle)}
                aria-label={t('p.sb.remove', { name: p.recipient.displayName })}
                className="rounded-full p-1 text-muted hover:bg-surface-2 hover:text-text"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div role="tablist" aria-label={t('p.sb.how')} className="flex gap-1 rounded-lg bg-surface-2 p-1">
        {(
          [
            { id: 'even', label: t('p.sb.even') },
            { id: 'shares', label: t('p.sb.shares') },
            { id: 'custom', label: t('p.sb.custom') },
          ] as const
        ).map((m) => (
          <button
            key={m.id}
            type="button"
            role="tab"
            aria-selected={method === m.id}
            onClick={() => onMethodChange(m.id)}
            className={cn(
              'flex-1 rounded-md px-3 py-2 text-sm font-medium transition-all',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              method === m.id ? 'bg-bg text-text shadow-e1' : 'text-muted hover:text-text',
            )}
          >
            {m.label}
          </button>
        ))}
      </div>

      {method !== 'even' && participants.length > 0 && (
        <ul className="space-y-2">
          {participants.map((p) => (
            <li key={p.handle} className="flex items-center gap-3 rounded-lg border border-border p-3">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {p.recipient.displayName}
              </span>
              <div className="relative w-32 shrink-0">
                <input
                  inputMode="decimal"
                  aria-label={
                    method === 'custom'
                      ? t('p.sb.amountFor', { name: p.recipient.displayName })
                      : t('p.sb.sharesFor', { name: p.recipient.displayName })
                  }
                  value={values[p.handle] ?? ''}
                  onChange={(e) =>
                    onValueChange(
                      p.handle,
                      method === 'custom'
                        ? e.target.value.replace(/[^\d.]/g, '')
                        : e.target.value.replace(/[^\d]/g, ''),
                    )
                  }
                  placeholder={method === 'custom' ? '0.00' : '1'}
                  dir="ltr"
                  className="h-10 w-full rounded-md border border-border bg-bg px-3 text-end tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                />
              </div>
              {method === 'shares' && weighted && (
                <span className="w-20 shrink-0 text-end text-xs text-muted tabular-nums">
                  ≈ {(weighted.unit * (Number(values[p.handle]) || 1)).toFixed(2)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* `custom` means the organiser typed every share, so their own is already
          among the numbers — offering to add another would double-count them. */}
      {method !== 'custom' && (
        <label className="flex items-center gap-3 rounded-lg border border-border p-3">
          <input
            type="checkbox"
            checked={includeMe}
            onChange={(e) => onIncludeMeChange(e.target.checked)}
            className="h-4 w-4 accent-[var(--color-primary)]"
          />
          <span className="text-sm">
            {t('p.sb.me')}
            <span className="block text-xs text-muted">{t('p.sb.meHint')}</span>
          </span>
        </label>
      )}

      {typed && Number(total) > 0 && (
        <div
          className={cn(
            'rounded-lg border p-4 text-sm',
            typed.diff === 0 ? 'border-success/30 bg-success/8' : 'border-warning/30 bg-warning/8',
          )}
          aria-live="polite"
        >
          {typed.diff === 0 ? (
            <p className="font-medium text-success">
              {t('p.sb.exact', { amount: typed.bill.toFixed(2), asset })}
            </p>
          ) : (
            <p className="font-medium text-warning">
              {typed.diff > 0
                ? t('p.sb.left', { amount: typed.diff.toFixed(2), asset })
                : t('p.sb.over', { amount: Math.abs(typed.diff).toFixed(2), asset })}
            </p>
          )}
          <p className="mt-1 text-xs text-muted">
            {t('p.sb.exactNote')}
          </p>
        </div>
      )}

      {method === 'even' && preview && (
        <div className="rounded-lg border border-border bg-surface p-4 text-sm" aria-live="polite">
          <p className="font-medium">
            {t('p.sb.split', { heads: preview.heads })}{' '}
            <Amount value={preview.each.toFixed(2)} asset={asset} size="sm" /> {t('p.sb.each')}
          </p>
          {preview.remainder > 0 && (
            <p className="mt-1 text-xs text-muted">
              {t('p.sb.remainder', { amount: preview.remainder.toFixed(2), asset })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
