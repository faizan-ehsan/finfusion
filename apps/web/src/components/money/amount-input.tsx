'use client';

/**
 * AmountInput (M02 §3) — minor-unit aware money entry.
 *
 * Rules it enforces so callers never have to:
 *  - at most `scale` decimal places (2 for fiat, 8 for BTC, …) — typing more is
 *    silently ignored rather than accepted and then rounded behind the user's back
 *  - digits and a single separator only; no signs, no exponents, no spaces
 *  - the raw string is handed up untouched, so the caller can pass it straight
 *    to `toMinor()` without a float ever touching the amount (ADR-006)
 */
import { forwardRef, useId, useMemo } from 'react';
import { cn } from '@/lib/cn';

export interface AmountInputProps {
  value: string;
  onChange: (next: string) => void;
  /** Decimal places allowed, from the asset registry. */
  scale?: number;
  asset?: string;
  label?: string;
  placeholder?: string;
  /** Shown under the field, e.g. "Available 10,000.00". */
  hint?: React.ReactNode;
  error?: string | null;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Rendered as a trailing button, typically "Max". */
  action?: { label: string; onClick: () => void };
  className?: string;
}

/** Keeps only digits and one separator, capped at `scale` decimals. */
export function sanitizeAmount(raw: string, scale: number): string {
  const cleaned = raw.replace(/[^\d.]/g, '');
  const [whole = '', ...rest] = cleaned.split('.');
  if (rest.length === 0) return whole;
  if (scale === 0) return whole;
  return `${whole}.${rest.join('').slice(0, scale)}`;
}

export const AmountInput = forwardRef<HTMLInputElement, AmountInputProps>(function AmountInput(
  { value, onChange, scale = 2, asset, label, placeholder = '0.00', hint, error, disabled, autoFocus, action, className },
  ref,
) {
  const id = useId();
  const describedBy = useMemo(
    () => [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined,
    [id, hint, error],
  );

  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="mb-1.5 block text-xs font-semibold text-muted">
          {label}
        </label>
      )}
      <div
        className={cn(
          'flex items-center gap-2 rounded-lg border bg-bg px-3 transition-colors focus-within:border-primary',
          error ? 'border-danger' : 'border-border',
          disabled && 'opacity-60',
        )}
      >
        <input
          ref={ref}
          id={id}
          // `inputMode` gives mobile a numeric keypad; type stays "text" so the
          // browser never reformats or clamps the value we control.
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={value}
          disabled={disabled}
          autoFocus={autoFocus}
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(sanitizeAmount(e.target.value, scale))}
          className="min-w-0 flex-1 bg-transparent py-3 font-display text-2xl font-bold tracking-tight text-text outline-none placeholder:text-muted/50"
        />
        {action && (
          <button
            type="button"
            onClick={action.onClick}
            disabled={disabled}
            className="shrink-0 rounded-md bg-primary/10 px-2 py-1 text-xs font-bold text-primary transition hover:bg-primary/20"
          >
            {action.label}
          </button>
        )}
        {asset && <span className="shrink-0 text-sm font-bold text-muted">{asset}</span>}
      </div>
      {hint && !error && (
        <p id={`${id}-hint`} className="mt-1.5 text-xs text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1.5 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
});
