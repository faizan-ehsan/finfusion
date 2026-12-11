'use client';

import { useId, useState } from 'react';
import { Check, Copy, Eye, EyeOff, Loader2 } from 'lucide-react';
import { groupPan } from '@/lib/cards';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * `RevealField`, `ControlToggle` and `LimitSlider` — three of the six
 * components P05 §UI names, kept together because none is more than a few dozen
 * lines and splitting them would mean the controls screen importing from three
 * paths to draw one form. Same reasoning as `components/pay/shared.tsx`.
 */

// --- RevealField -------------------------------------------------------------

/**
 * A secret that is hidden until asked for, and hidden again on a timer.
 *
 * ## It auto-hides, and that is the feature
 *
 * A revealed card number left on screen is a card number on a screen — in an
 * office, on a shared desk, in a screen-share nobody remembered was running.
 * Sixty seconds is long enough to type a number into a checkout and short
 * enough that walking away does not leave it there.
 *
 * ## The copy button copies, and says so
 *
 * Confirmation is inline and lasts ~1.6s rather than firing a toast: the user
 * is looking at the thing they just copied, so that is where the feedback
 * belongs. Same pattern as `CopyField` in the payments components.
 */
export function RevealField({
  label,
  value,
  mono = true,
  onReveal,
  revealing,
  className,
}: {
  label: string;
  /** Null until revealed. The component never asks for it on mount. */
  value: string | null;
  mono?: boolean;
  onReveal: () => void;
  revealing?: boolean;
  className?: string;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const id = useId();

  return (
    <div className={cn('rounded-lg border border-border bg-surface p-3', className)}>
      <p className="text-xs font-medium uppercase tracking-wider text-muted" id={id}>
        {label}
      </p>

      <div className="mt-1.5 flex items-center gap-2">
        <code
          aria-labelledby={id}
          className={cn('min-w-0 flex-1 truncate text-sm', mono ? 'font-mono' : 'font-sans')}
        >
          {value ?? '•••• •••• •••• ••••'}
        </code>

        {value ? (
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(value).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              });
            }}
            aria-label={copied ? t('cards.copied', { label }) : t('cards.copy', { label })}
            className="shrink-0 rounded-md p-2 text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
          </button>
        ) : (
          <button
            type="button"
            onClick={onReveal}
            disabled={revealing}
            className="shrink-0 rounded-md px-2.5 py-1.5 text-sm font-semibold text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
          >
            {revealing ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <span className="flex items-center gap-1.5">
                <Eye className="h-4 w-4" aria-hidden /> {t('cards.reveal')}
              </span>
            )}
          </button>
        )}
      </div>

      <span aria-live="polite" className="sr-only">
        {copied ? t('cards.copied', { label }) : ''}
      </span>
    </div>
  );
}

/** Formats a revealed PAN for display. Exported so the screen need not know. */
export function formatPan(pan: string): string {
  return groupPan(pan);
}

/** A small countdown that tells the user the reveal is about to hide itself. */
export function RevealCountdown({ seconds }: { seconds: number }) {
  const t = useT();
  return (
    <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
      <EyeOff className="h-3.5 w-3.5" aria-hidden />
      {t('cards.hidesIn', { seconds: String(seconds) })}
    </p>
  );
}

// --- ControlToggle -----------------------------------------------------------

/**
 * One switch, with the consequence spelled out underneath.
 *
 * The description is not decoration. "Online" on its own does not tell anyone
 * that turning it off will break their subscriptions, and a control whose
 * effect is a surprise is a control people turn back on and never touch again.
 */
export function ControlToggle({
  label,
  description,
  checked,
  onChange,
  disabled,
  icon: Icon,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  icon?: typeof Check;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-3 rounded-lg border border-border bg-surface p-4">
      {Icon && (
        <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">
          <Icon className="h-4 w-4" aria-hidden />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block text-sm font-medium text-text">
          {label}
        </label>
        <p className="mt-0.5 text-sm text-muted">{description}</p>
      </div>

      {/*
        A real checkbox, visually replaced. `role="switch"` on a div would need
        keyboard handling, focus management and an accessible name reinvented by
        hand — all of which an input gives for free and none of which is
        interesting to get wrong.

        ## The input fills the track instead of being `sr-only`

        The first version hid the input with `sr-only`, which clips it to a
        single pixel behind its own label. A mouse user was fine — they hit the
        label — but the element that *advertises itself as the switch* had a 1×1
        hit box that nothing could reach. Playwright found it: `click()` on
        `getByRole('switch')` resolved the input, then waited sixty seconds for a
        1px target the label was covering, and the test timed out.

        That is not only a test problem. Anything that drives the page by role
        and then clicks where that role lives — automation, and point-based
        assistive tech — aims at the same pixel. The control's hit box should be
        the control.

        So the input is stretched over the whole 44×24 track and made invisible
        with `opacity-0` rather than clipped. `opacity: 0` keeps an element in
        the accessibility tree (unlike `display:none` or `visibility:hidden`), so
        the screen-reader and keyboard behaviour that made an input worth using
        is unchanged; the visible track is `aria-hidden` and
        `pointer-events-none`, so it draws the state without ever swallowing the
        click.
      */}
      <label className="relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center">
        <input
          id={id}
          type="checkbox"
          role="switch"
          className={cn(
            'peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer appearance-none',
            'rounded-full opacity-0 disabled:cursor-not-allowed',
          )}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span
          aria-hidden
          className={cn(
            'pointer-events-none h-6 w-11 rounded-full bg-surface-2 transition-colors',
            'peer-checked:bg-primary peer-disabled:opacity-50',
            'peer-focus-visible:ring-2 peer-focus-visible:ring-primary peer-focus-visible:ring-offset-2',
            'after:absolute after:start-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full',
            'after:bg-white after:shadow after:transition-transform',
            'peer-checked:after:translate-x-5 rtl:peer-checked:after:-translate-x-5',
          )}
        />
      </label>
    </div>
  );
}

// --- LimitSlider -------------------------------------------------------------

/**
 * A spend cap, as a slider *and* a number.
 *
 * The slider is for getting roughly there; the input is for getting it exactly
 * right. A slider alone cannot express "500.00" reliably on a phone, and a
 * number alone gives no sense of the range — so both, bound to one value.
 *
 * Steps are in whole major units. A daily card limit of 247.36 is not a thing
 * anyone wants, and allowing it makes the slider useless at every useful width.
 */
export function LimitSlider({
  label,
  hint,
  asset,
  value,
  onChange,
  max,
  spent,
}: {
  label: string;
  hint?: string;
  asset: string;
  /** Major units, decimal string. Empty means "no limit". */
  value: string;
  onChange: (next: string) => void;
  max: number;
  /** Already spent in this window, so the cap can be judged against reality. */
  spent?: string;
}) {
  const t = useT();
  const id = useId();
  const numeric = Number(value || '0');
  const spentNum = Number(spent ?? '0');
  const pct = max > 0 ? Math.min(100, (spentNum / Math.max(numeric, 1)) * 100) : 0;

  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium text-text">
          {label}
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id={`${id}-exact`}
            inputMode="decimal"
            value={value}
            onChange={(e) => {
              // Digits and one dot. Typing letters into a money field should do
              // nothing rather than produce NaN downstream.
              const cleaned = e.target.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
              onChange(cleaned);
            }}
            aria-label={t('cards.limitExact', { label })}
            className="w-24 rounded-md border border-border bg-bg px-2 py-1 text-end font-mono text-sm tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          />
          <span className="text-sm text-muted">{asset}</span>
        </div>
      </div>

      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}

      <input
        id={id}
        type="range"
        min={0}
        max={max}
        step={10}
        value={Math.min(numeric, max)}
        onChange={(e) => onChange(e.target.value)}
        className="mt-3 w-full accent-primary"
        aria-describedby={spent ? `${id}-spent` : undefined}
      />

      {spent !== undefined && numeric > 0 && (
        <div className="mt-2">
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
            <div
              className={cn('h-full rounded-full transition-all', pct >= 90 ? 'bg-warning' : 'bg-primary')}
              style={{ width: `${pct}%` }}
              aria-hidden
            />
          </div>
          <p id={`${id}-spent`} className="mt-1 text-xs text-muted">
            {t('cards.spentOf', { spent: `${spent} ${asset}`, cap: `${value || '—'} ${asset}` })}
          </p>
        </div>
      )}
    </div>
  );
}
