import { describe, expect, it } from 'vitest';
import { subtractDecimals, sumDecimals } from '../decimal';

describe('sumDecimals', () => {
  it('adds money strings exactly, where floats would drift', () => {
    expect(sumDecimals(['0.10', '0.20'])).toBe('0.30');
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(sumDecimals(['12.50', '7.25', '0.25'])).toBe('20.00');
  });

  it('keeps the currency’s own scale — none for JPY, three for KWD', () => {
    expect(sumDecimals(['1000', '250'], 0)).toBe('1250');
    expect(sumDecimals(['1.234', '0.001'])).toBe('1.235');
  });

  it('writes an empty sum at the minimum scale', () => {
    expect(sumDecimals([])).toBe('0.00');
    expect(sumDecimals([], 0)).toBe('0');
  });

  it('skips blanks and nonsense rather than guessing', () => {
    expect(sumDecimals(['1.00', null, undefined, '', 'abc', '2.00'])).toBe('3.00');
  });

  it('handles negatives and integers past 2^53', () => {
    expect(sumDecimals(['5.00', '-7.50'])).toBe('-2.50');
    expect(sumDecimals(['-0.05'])).toBe('-0.05');
    expect(sumDecimals(['90071992547409.93', '0.01'])).toBe('90071992547409.94');
  });
});

describe('subtractDecimals', () => {
  it('takes one away from the other', () => {
    expect(subtractDecimals('10.00', '2.90')).toBe('7.10');
    expect(subtractDecimals('1.00', '-1.00')).toBe('2.00');
    expect(subtractDecimals('1.00', '1.00')).toBe('0.00');
  });
});
