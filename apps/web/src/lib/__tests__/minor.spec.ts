import { describe, expect, it } from 'vitest';
import { major } from '../minor';

/**
 * Minor-unit rendering, and the ways `/100` gets money wrong.
 *
 * Every case here is one this app can actually hit: the assets it supports span
 * scales 0, 2, 6 and 8 (`money.ts` says the cache is bounded by those four), and
 * crypto balances at scale 8 comfortably exceed what a double can hold exactly.
 */

describe('major', () => {
  it('renders the ordinary case', () => {
    expect(major('12345', 2)).toBe('123.45');
  });

  it('renders scale 0 without a decimal point', () => {
    // JPY. `/100` would show ¥1,000 as "10.00" — off by two orders of
    // magnitude, and plausible enough on screen to go unreported.
    expect(major('1000', 0)).toBe('1,000');
  });

  it('renders scale 3', () => {
    // KWD. The other direction: `/100` would show KWD 1.234 as "12.34".
    expect(major('1234', 3)).toBe('1.234');
  });

  it('renders scale 8 for crypto', () => {
    expect(major('123456789', 8)).toBe('1.23456789');
  });

  it('pads a value smaller than one unit', () => {
    expect(major('5', 2)).toBe('0.05');
    expect(major('5', 8)).toBe('0.00000005');
  });

  it('renders zero at every scale', () => {
    expect(major('0', 0)).toBe('0');
    expect(major('0', 2)).toBe('0.00');
    expect(major('0', 8)).toBe('0.00000000');
  });

  it('keeps every digit of an amount too large for a double', () => {
    /*
     * The reason this function does string surgery instead of arithmetic.
     * `Number('123456789012345678') / 1e8` is 1234567890.1234567 — the last
     * digits are gone before the division even happens, because the literal
     * itself exceeds 2^53. A satoshi-denominated balance reaches this range.
     */
    expect(major('123456789012345678', 8)).toBe('1,234,567,890.12345678');
  });

  it('groups a whole part that itself exceeds 2^53', () => {
    /*
     * Added after mutation testing: replacing `BigInt(whole)` with
     * `Number(whole)` in the grouping step passed every test above, because
     * their whole parts were all small enough for a double to hold exactly.
     * The case above has an eighteen-digit *input* but only a ten-digit whole
     * part, so it proved less than its name suggested.
     *
     * Here the whole part is nineteen digits. `Number` renders it as
     * 1,234,567,890,123,456,800 — the tail silently rewritten.
     */
    expect(major(`1234567890123456789${'0'.repeat(8)}`, 8)).toBe(
      '1,234,567,890,123,456,789.00000000',
    );
  });

  it('signs a negative with a Unicode minus', () => {
    expect(major('-2500', 2)).toBe('−25.00');
  });

  it('can be asked not to sign or group', () => {
    expect(major('-1234567', 2, { sign: false, group: false })).toBe('12345.67');
  });

  it('returns the input unchanged when it is not a minor-unit amount', () => {
    /*
     * Deliberate. An empty string or a partial response rendering as a
     * confident "0.00" is a balance the user believes; rendering the raw value
     * is visibly wrong and gets reported. Same reasoning as `translate`
     * returning its key rather than an empty string.
     */
    expect(major('', 2)).toBe('');
    expect(major('12.34', 2)).toBe('12.34');
    expect(major('abc', 2)).toBe('abc');
  });

  it('falls back to scale 2 when handed a nonsense scale', () => {
    expect(major('12345', -1)).toBe('123.45');
    expect(major('12345', 1.5)).toBe('123.45');
  });
});
