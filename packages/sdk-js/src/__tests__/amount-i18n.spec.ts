import { describe, expect, it } from 'vitest';
import { amountProblem, compareDecimal, parseDecimal } from '../amount.js';
import { MESSAGES, directionOf, pickLocale, translate } from '../i18n.js';

describe('amounts a customer types', () => {
  it('reads decimal strings, and nothing else', () => {
    expect(parseDecimal('10')).toBe('10');
    expect(parseDecimal(' 1,250.50 ')).toBe('1250.50');
    expect(parseDecimal('10.')).toBeNull();
    expect(parseDecimal('-5')).toBeNull();
    expect(parseDecimal('1e3')).toBeNull();
    expect(parseDecimal('ten')).toBeNull();
    expect(parseDecimal(10)).toBeNull();
  });

  it('compares by digits, not floating point', () => {
    expect(compareDecimal('0.1', '0.10')).toBe(0);
    expect(compareDecimal('5', '4.99')).toBe(1);
    expect(compareDecimal('9007199254740993.01', '9007199254740993.02')).toBe(-1);
  });

  it('holds an amount to the button’s range', () => {
    expect(amountProblem('10.00', '5.00', '200.00')).toBeNull();
    expect(amountProblem('5', '5.00', null)).toBeNull();
    expect(amountProblem('4.99', '5.00', '200.00')).toBe('below_min');
    expect(amountProblem('200.01', null, '200.00')).toBe('above_max');
    expect(amountProblem('0', null, null)).toBe('invalid');
    expect(amountProblem('', null, null)).toBe('invalid');
  });
});

describe('the SDK’s words', () => {
  it('has every message in both languages', () => {
    expect(Object.keys(MESSAGES.ur).sort()).toEqual(Object.keys(MESSAGES.en).sort());
    for (const [key, text] of Object.entries(MESSAGES.ur)) {
      expect(text, key).not.toBe('');
      // The same placeholders, so no Urdu sentence loses its amount.
      const holes = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
      expect(holes(text), key).toEqual(holes(MESSAGES.en[key as keyof typeof MESSAGES.en]));
    }
  });

  it('fills placeholders, and follows the page’s language', () => {
    expect(translate('en', 'between', { min: '5.00 USD', max: '200.00 USD' })).toBe('Between 5.00 USD and 200.00 USD');
    expect(pickLocale(undefined, 'ur-PK')).toBe('ur');
    expect(pickLocale(undefined, 'en-GB')).toBe('en');
    expect(pickLocale('ur', 'en')).toBe('ur');
    expect(pickLocale(undefined, null)).toBe('en');
    expect(directionOf('ur')).toBe('rtl');
    expect(directionOf('en')).toBe('ltr');
  });
});
