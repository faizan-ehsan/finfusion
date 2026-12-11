'use client';

/**
 * AssetSelect (M02 §3) — pick a currency.
 *
 * A native <select> on purpose: it is keyboard- and screen-reader-correct for
 * free, opens as a proper picker on mobile, and this list is short. The custom
 * styling wraps it rather than replacing it.
 */
import { useId } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/cn';

export interface AssetOption {
  code: string;
  name?: string;
  symbol?: string;
  type?: string;
}

export interface AssetSelectProps {
  value: string;
  onChange: (code: string) => void;
  options: AssetOption[];
  label?: string;
  /** Codes to grey out — e.g. the asset already chosen on the other side. */
  disabledCodes?: string[];
  disabled?: boolean;
  className?: string;
}

export function AssetSelect({
  value,
  onChange,
  options,
  label,
  disabledCodes = [],
  disabled,
  className,
}: AssetSelectProps) {
  const id = useId();
  const blocked = new Set(disabledCodes);

  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="mb-1.5 block text-xs font-semibold text-muted">
          {label}
        </label>
      )}
      <div className="relative">
        <select
          id={id}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className={cn(
            'w-full appearance-none rounded-lg border border-border bg-bg py-3 ps-3 pe-9',
            'font-semibold text-text outline-none transition-colors focus:border-primary',
            disabled && 'opacity-60',
          )}
        >
          {options.map((o) => (
            <option key={o.code} value={o.code} disabled={blocked.has(o.code)}>
              {o.code}
              {o.name ? ` — ${o.name}` : ''}
            </option>
          ))}
        </select>
        <ChevronDown
          className="pointer-events-none absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
          aria-hidden
        />
      </div>
    </div>
  );
}
