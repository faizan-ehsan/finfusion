import { describe, expect, it } from 'vitest';
import { en } from '../i18n/en';
import { ur } from '../i18n/ur';
import { translate } from '../i18n/translate';

/**
 * The dictionaries, and the parts the compiler cannot check.
 *
 * `ur.ts` is typed `Record<MessageKey, string>`, so a *missing* key already
 * fails the build — that is the strongest guarantee and it needs no test. What
 * the type system will happily accept is an **empty** string, a key left in
 * English, or a placeholder that exists in one language and not the other.
 * Each of those reaches a user as a blank label, an untranslated screen, or a
 * sentence with `{{asset}}` printed in it.
 *
 * This is the same failure `services/notification/.../template-keys.spec.ts`
 * exists for, one layer up: there the risk was a template rendering empty and
 * delivering successfully; here it is a button with no words on it.
 */

describe('the Urdu dictionary', () => {
  it('covers every English key, with nothing left blank', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(ur[key], `${key} is missing from ur.ts`).toBeDefined();
      expect(ur[key].trim().length, `${key} is blank in Urdu`).toBeGreaterThan(0);
    }
  });

  it('adds no key English does not have', () => {
    // The reverse direction. An orphan here is a string nobody can reach —
    // dead weight that reads as coverage.
    const english = new Set(Object.keys(en));
    for (const key of Object.keys(ur)) {
      expect(english.has(key), `${key} is in ur.ts but not en.ts`).toBe(true);
    }
  });

  it('is actually translated, not copied', () => {
    /*
     * The failure this catches is the tempting one: filling `ur.ts` with the
     * English strings to make the build pass, intending to translate later.
     * Every value would be present, every type would check, and the app would
     * be in English with `dir="rtl"` — which is worse than untranslated,
     * because it looks finished.
     *
     * A handful of values are legitimately identical across languages (proper
     * nouns, symbols). Each one on this list is justified beside it.
     */
    const SAME_IN_BOTH: string[] = [
      // P5.11. `{{device}} · •••• {{last4}}` — two placeholders, a separator
      // and the masked-digits convention. There is no word in it to translate;
      // the device name is the user's own and the digits are digits.
      'cards.walletDevice',
      // P6.5. `{{quantity}} × {{price}}` and `{{label}} {{rate}}%` — an invoice
      // line's arithmetic. The tax label is the business's own word ("GST"),
      // and the rest is numbers and symbols that read the same in Urdu.
      'invoice.lineDetail',
      'invoice.lineTax',
      // Phase 0–7 audit. `{{from}}/{{to}} {{direction}} {{rate}}` — a currency
      // pair and a rate; the direction word is filled in already translated.
      'm.al.pair',
    ];
    const copied = (Object.keys(en) as Array<keyof typeof en>).filter(
      (k) => en[k] === ur[k] && !SAME_IN_BOTH.includes(k),
    );
    expect(copied, 'these are still the English string').toEqual([]);
  });

  it('keeps the same placeholders in both languages', () => {
    /*
     * `{{asset}}` present in English and absent in Urdu means an Urdu user is
     * told "there is not enough in your wallet" without being told *which*
     * wallet. Absent in English and present in Urdu is worse: the literal
     * `{{asset}}` renders on screen.
     */
    const holders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(holders(ur[key]), `${key} placeholders differ`).toEqual(holders(en[key]));
    }
  });

  it('uses Western numerals, which is what every bank statement shows', () => {
    // Eastern Arabic numerals beside a statement in Western ones is a
    // reconciliation problem rather than a nicety — see the note in `ur.ts`.
    for (const [key, value] of Object.entries(ur)) {
      expect(/[٠-٩۰-۹]/.test(value), `${key} uses Eastern numerals`).toBe(false);
    }
  });
});

describe('translate', () => {
  it('returns the locale’s string', () => {
    expect(translate('en', 'action.continue')).toBe('Continue');
    expect(translate('ur', 'action.continue')).toBe('جاری رکھیں');
  });

  it('fills placeholders', () => {
    expect(translate('en', 'error.insufficientFunds', { asset: 'USD' })).toBe(
      'Not enough in your USD wallet.',
    );
    expect(translate('ur', 'error.insufficientFunds', { asset: 'PKR' })).toContain('PKR');
  });

  it('isolates filled-in values in Urdu, so "10.75 USD" is not shown as "USD 10.75"', () => {
    const urdu = translate('ur', 'checkout.cancel', { name: 'Chai & Co.' });
    expect(urdu).toContain('\u2068Chai & Co.\u2069');
    // Adjacent placeholders are one value and are isolated together; one by one,
    // the space between them still took the RTL direction.
    expect(translate('ur', 'checkout.payButton', { amount: '10.75', asset: 'USD' })).toContain('\u206810.75 USD\u2069');
    // English is not touched — its strings are compared verbatim elsewhere.
    expect(translate('en', 'checkout.cancel', { name: 'Chai & Co' })).toBe('Cancel and return to Chai & Co');
  });

  it('leaves an unsupplied placeholder visible rather than blank', () => {
    /*
     * Deliberate. A caller that forgot a variable produces a sentence with
     * `{{asset}}` in it, which somebody reports on the first screenshot. The
     * alternative — substituting an empty string — produces "Not enough in
     * your  wallet.", which reads like clumsy copy and gets ignored.
     */
    expect(translate('en', 'error.insufficientFunds', {})).toContain('{{asset}}');
  });

  it('returns the key when asked for one that does not exist', () => {
    // Only reachable through a cast, but the answer still matters: a visible
    // key is a bug report, an empty string is a silent hole.
    expect(translate('en', 'nope.not.real' as never)).toBe('nope.not.real');
  });
});
