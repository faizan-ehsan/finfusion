'use client';

/**
 * EN / اردو switch. Flipping to Urdu sets `dir="rtl"` on <html>, which mirrors
 * the whole layout via CSS logical properties (M02 §2).
 *
 * Rendered as a two-option radio group rather than a toggle button so the
 * current language is announced, not inferred.
 */
import { Languages } from 'lucide-react';
import { useDirection, type Locale } from '@/lib/direction';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * The visible label stays in its own script — `EN` and `اردو` — because a
 * language switch has to be readable by somebody who cannot read the *current*
 * language. That is the one control in the app where translating the label
 * would defeat it.
 *
 * The **accessible** name is translated, because a screen-reader user has
 * already chosen their language and hears the whole interface in it.
 */
const OPTIONS: Array<{ code: Locale; label: string; aria: MessageKey }> = [
  { code: 'en', label: 'EN', aria: 'pref.english' },
  { code: 'ur', label: 'اردو', aria: 'pref.urdu' },
];

export function LanguageToggle({ className }: { className?: string }) {
  const { locale, setLocale } = useDirection();
  const t = useT();

  return (
    <div
      role="radiogroup"
      aria-label={t('pref.language')}
      className={cn(
        'inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5',
        className,
      )}
    >
      <Languages className="ms-1.5 h-3.5 w-3.5 text-muted" aria-hidden />
      {OPTIONS.map((o) => (
        <button
          key={o.code}
          role="radio"
          aria-checked={locale === o.code}
          aria-label={t(o.aria)}
          onClick={() => setLocale(o.code)}
          className={cn(
            'rounded-md px-2 py-1 text-xs font-bold transition-colors',
            locale === o.code
              ? 'bg-primary/10 text-primary'
              : 'text-muted hover:bg-surface-2 hover:text-text',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
