# Copy, in two languages

Urdu is a first-class language for this product's primary market, so a screen is
not finished until it reads correctly in both. RTL has been handled since M02 —
`lib/direction.tsx` writes `dir`/`lang` onto `<html>` before first paint and the
components use CSS logical properties, so the layout mirrors itself. What was
missing until the clear-down before P4.10 was the words.

## Using it

```tsx
'use client';
import { useT } from '@/lib/i18n';

export function PayButton() {
  const t = useT();
  return <Button>{t('action.confirm')}</Button>;
}
```

With a variable:

```tsx
t('error.insufficientFunds', { asset: 'PKR' })
```

Outside React — an error formatter, a toast helper — use the pure function
instead of pretending to be a component:

```ts
import { translate } from '@/lib/i18n/translate';
translate(locale, 'error.network');
```

## Adding a string

1. Add the key to `en.ts`.
2. Add it to `ur.ts`. **The build fails until you do** — `ur.ts` is typed
   `Record<MessageKey, string>` against `en.ts`, so a missing translation is a
   compile error rather than a blank label at runtime.
3. Run `npm test`. The dictionary spec checks the things the compiler cannot:
   blank values, strings still in English, and placeholders present in one
   language and not the other.

Keys are flat and dotted (`nav.home`), grouped by area. Nesting reads better in
the file and worse everywhere else — it makes the `keyof` guarantee above
impossible without recursive types, and turns a missing branch into
`undefined.home`.

## Why no i18n library

The app needs a keyed lookup and `{{var}}` interpolation. It does not need ICU
message syntax, lazy namespace loading, or a locale negotiator, and each of
those is a dependency and a second way to write a string. Keeping both
dictionaries as TypeScript buys the guarantee that matters more than any of it:
a missing translation does not compile.

`Intl.PluralRules` is in the platform if plural handling is needed later.

## Conventions

- **`{{name}}` interpolation**, matching
  `services/notification/src/templates/templates.ts`, so there is one convention
  across the product rather than two.
- **Western numerals in Urdu copy.** Every bank statement, IBAN and card number
  a user compares against uses them; Eastern Arabic numerals beside a statement
  in Western ones is a reconciliation problem, not a nicety.
- **Translate, don't transliterate.** "Pay" is `ادائیگی`, not `پے`.
- **A missing key renders as the key.** `error.insufficientFunds` on screen is
  a bug report; an empty string is the silent-blank failure the notification
  service shipped with and `template-keys.spec.ts` was written for.
- **Filled-in values are isolated in Urdu.** `translate()` wraps each value — or
  a run of placeholders joined by spaces, like `{{amount}} {{asset}}`, as one —
  in U+2068 … U+2069. Without it "10.75 USD" inside an Urdu sentence showed as
  "USD 10.75". Nothing to do at the call site; just keep an amount and its
  currency next to each other in the copy. English output is unchanged.
- **Text you did not write goes in `<bdi>`.** A merchant's name or message, a
  server's error sentence — anything whose language is not the reader's — so its
  punctuation stays where its author put it inside the RTL layout.

## What is not done yet

The dictionaries cover the **shared chrome** — navigation, action verbs, states,
actionable errors, money labels, preferences — and the language toggle uses
them. The 36 screens built before this existed still hold their own English
strings inline.

That is deliberate rather than forgotten: retrofitting them is a large
mechanical pass with real regression surface and none of it is needed for the
next chunk. The rule going forward is the useful half — **every new screen uses
`t()` from the first line**, so the untranslated set shrinks rather than grows.
Tracked in `docs/known-gaps.md`.
