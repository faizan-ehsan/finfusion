import { en, type MessageKey } from './en';
import { ur } from './ur';

/**
 * The locales this app has copy for.
 *
 * Declared here rather than imported from `@/lib/direction`, and the reason is
 * mechanical: this module is deliberately free of React and of path aliases so
 * the dictionaries can be tested without a bundler resolving `@/`. The two are
 * kept in step by the assignability check in `index.tsx`, which fails to
 * compile if `direction.tsx` ever adds a locale this file has no dictionary
 * for — which is the failure worth catching, since the alternative is a
 * language a user can select and nothing to show them in it.
 */
export type TranslatableLocale = 'en' | 'ur';

const DICTIONARIES: Record<TranslatableLocale, Record<MessageKey, string>> = { en, ur };

/**
 * Looks up a message and fills its `{{placeholders}}`.
 *
 * Pure, so it works in an error formatter or a toast helper as readily as in a
 * component — translating should not require pretending to be React.
 *
 * ## What it does when something is missing, and why
 *
 * A **missing key** returns the key itself. An interface reading
 * `error.insufficientFunds` is obviously broken and gets reported on sight;
 * an empty string is the silent-blank failure the notification service shipped
 * with, where a mistyped key rendered an empty title and delivered
 * successfully.
 *
 * An **unsupplied variable** leaves `{{asset}}` visible for the same reason.
 * Substituting an empty string gives "Not enough in your  wallet.", which reads
 * as clumsy copy and gets ignored rather than fixed.
 *
 * ## Values are isolated in right-to-left locales
 *
 * In Urdu every filled-in value is wrapped in FIRST STRONG ISOLATE … POP
 * DIRECTIONAL ISOLATE (U+2068 … U+2069), the way Fluent and ICU do it. Without
 * that, "{{amount}} ادا کریں" with "10.75 USD" rendered as "USD 10.75 ادا کریں":
 * the space between the number and the code is neutral, sits between a number
 * and a Latin word inside a right-to-left paragraph, and so takes the
 * paragraph's direction — splitting one value into two runs shown in reverse.
 * A business name ending in punctuation had the same problem. The isolate makes
 * each value one unit laid out by its own first strong character.
 *
 * Placeholders separated only by spaces — "{{amount}} {{asset}}" — are one
 * value to a reader and are isolated *together*. Isolating them one by one
 * leaves the space between two isolates, which are neutral, so it still takes
 * the paragraph's direction and the pair is still shown reversed.
 *
 * English is left alone: its strings are compared verbatim by tests and tools,
 * and an LTR paragraph does not split an LTR value.
 */
const RTL_LOCALES: ReadonlySet<TranslatableLocale> = new Set(['ur']);
const FSI = '\u2068';
const PDI = '\u2069';

export function translate(
  locale: TranslatableLocale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  // Falls back to English rather than to nothing: a key added in one release
  // and translated in the next should show *words*, in whichever language.
  const message = DICTIONARIES[locale][key] ?? en[key] ?? key;
  if (!vars) return message;
  const fill = (group: string): string =>
    group.replace(/\{\{(\w+)\}\}/g, (full, name: string) => (name in vars ? String(vars[name]) : full));
  if (!RTL_LOCALES.has(locale)) return fill(message);
  // A run of placeholders joined by spaces is one value: isolate the run.
  return message.replace(/\{\{\w+\}\}(?: \{\{\w+\}\})*/g, (group) => {
    const filled = fill(group);
    // Nothing supplied: leave the visible {{name}} alone, unwrapped.
    return filled === group ? group : `${FSI}${filled}${PDI}`;
  });
}

export { en, ur };
export type { MessageKey };
