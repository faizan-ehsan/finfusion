'use client';

import { useCallback } from 'react';
import { useDirection, type Locale } from '@/lib/direction';
import { translate, type MessageKey, type TranslatableLocale } from './translate';

/**
 * Translation, on top of the locale `DirectionProvider` already owns.
 *
 * ## Why there is no i18n library here
 *
 * The app needs a keyed lookup and `{{var}}` interpolation. It does not need
 * ICU message syntax, lazy namespace loading or a locale negotiator — and each
 * of those is a dependency, a bundle, and a second way to write a string. Both
 * dictionaries are TypeScript, which buys the guarantee that matters more than
 * any of it: **a missing translation does not compile**, because `ur.ts` is
 * typed `Record<MessageKey, string>` against `en.ts`.
 *
 * If plural rules are needed later, `Intl.PluralRules` is in the platform.
 *
 * ## The locale lives in one place
 *
 * `DirectionProvider` already persists it, writes `lang`/`dir` onto `<html>`
 * before first paint, and exposes `setLocale`. A second provider holding a
 * second copy of "what language is this" is how the two drift — a page in
 * English with `dir="rtl"`, or the reverse. So this hangs off the existing
 * context rather than introducing one.
 */

/**
 * Fails to compile if `direction.tsx` gains a locale with no dictionary.
 *
 * The two files are deliberately not coupled at runtime — `translate.ts` avoids
 * React and path aliases so the dictionaries stay testable without a bundler —
 * so this is the seam where they are checked against each other. Without it, a
 * third locale added to the toggle would be selectable, would flip the layout,
 * and would show nothing.
 */
const _localesAreCovered: TranslatableLocale = null as unknown as Locale;
void _localesAreCovered;

/**
 * The hook every component uses.
 *
 * Returns `t` rather than the dictionary, so a component cannot hold a stale
 * one across a language change: `t` closes over the current locale and is
 * rebuilt when it changes, which is what re-renders the UI into Urdu on toggle.
 */
export function useT(): (key: MessageKey, vars?: Record<string, string | number>) => string {
  const { locale } = useDirection();
  return useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => translate(locale, key, vars),
    [locale],
  );
}

export { translate };
export type { MessageKey };
