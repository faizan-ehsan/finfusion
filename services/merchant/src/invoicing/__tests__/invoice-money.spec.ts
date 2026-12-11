import { describe, expect, it } from 'vitest';
import { DomainError } from '@finfusion/dto';
import {
  divRoundHalfUp,
  formatQuantity,
  formatTaxRate,
  lineAmounts,
  owed,
  parseLines,
  parseQuantity,
  parseTaxRate,
  totals,
} from '../money.js';
import { wrap } from '../invoice-pdf.js';

function issue(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError) return e.details?.[0]?.issue;
    throw e;
  }
  return undefined;
}

describe('invoice arithmetic', () => {
  it('rounds half up, once, in integers', () => {
    expect(divRoundHalfUp(5n, 10n)).toBe(1n);
    expect(divRoundHalfUp(4n, 10n)).toBe(0n);
    expect(divRoundHalfUp(15n, 10n)).toBe(2n);
    expect(divRoundHalfUp(0n, 7n)).toBe(0n);
    expect(() => divRoundHalfUp(-1n, 2n)).toThrow();
  });

  it('prices a line as unit × quantity, then tax on that subtotal', () => {
    // 1.5 hours at 33.33 = 49.995 → 50.00; 17% of 50.00 = 8.50
    expect(lineAmounts(3333n, 1500n, 1700)).toEqual({ subtotalMinor: 5000n, taxMinor: 850n });
    // 16.5% of 10.01 = 1.65165 → 1.65
    expect(lineAmounts(1001n, 1000n, 1650)).toEqual({ subtotalMinor: 1001n, taxMinor: 165n });
    expect(lineAmounts(1000n, 3000n, 0)).toEqual({ subtotalMinor: 3000n, taxMinor: 0n });
  });

  it('totals the lines exactly, and reports what is owed and any overpayment', () => {
    const lines = parseLines(
      [
        { description: 'Design', quantity: '1.5', unitAmount: '33.33', taxRate: '17' },
        { description: 'Hosting', unitAmount: '10.01', taxRate: '16.5' },
      ],
      2,
    );
    expect(totals(lines)).toEqual({ subtotalMinor: 6001n, taxMinor: 1015n, totalMinor: 7016n });
    expect(owed(7016n, 2000n)).toEqual({ amountDueMinor: 5016n, overpaidMinor: 0n });
    expect(owed(7016n, 8000n)).toEqual({ amountDueMinor: 0n, overpaidMinor: 984n });
  });

  it('reads quantities and rates exactly, and refuses what it cannot represent', () => {
    expect(parseQuantity('2', 'q')).toBe(2000n);
    expect(parseQuantity(1.25, 'q')).toBe(1250n);
    expect(formatQuantity(1250n)).toBe('1.25');
    expect(formatQuantity(3000n)).toBe('3');
    expect(issue(() => parseQuantity('1.2345', 'q'))).toBe('malformed');
    expect(issue(() => parseQuantity('0', 'q'))).toBe('not_positive');
    expect(issue(() => parseQuantity('-1', 'q'))).toBe('malformed');
    expect(issue(() => parseQuantity('200000', 'q'))).toBe('too_large');

    expect(parseTaxRate('17', 'r')).toBe(1700);
    expect(parseTaxRate('16.5', 'r')).toBe(1650);
    expect(parseTaxRate(undefined, 'r')).toBe(0);
    expect(formatTaxRate(1650)).toBe('16.5');
    expect(formatTaxRate(0)).toBe('0');
    expect(issue(() => parseTaxRate('101', 'r'))).toBe('malformed');
    expect(issue(() => parseTaxRate('17.555', 'r'))).toBe('malformed');
  });

  it('needs one to a hundred lines, each described and priced above zero', () => {
    expect(issue(() => parseLines([], 2))).toBe('empty');
    expect(issue(() => parseLines(Array.from({ length: 101 }, () => ({ description: 'x', unitAmount: '1.00' })), 2))).toBe('too_many');
    expect(issue(() => parseLines([{ description: '', unitAmount: '1.00' }], 2))).toBe('malformed');
    expect(issue(() => parseLines([{ description: 'x', unitAmount: '0.00' }], 2))).toBe('not_positive');
    expect(issue(() => parseLines([{ description: 'x', unitAmount: '1.005' }], 2))).toBe('too_precise');
    // 0.001 of 0.01 rounds to nothing — refused rather than billed as zero.
    expect(issue(() => parseLines([{ description: 'x', quantity: '0.001', unitAmount: '0.01' }], 2))).toBe('rounds_to_zero');
  });
});

describe('PDF text wrapping', () => {
  it('keeps lines inside the column, honours line breaks, and cuts a word too long to fit', () => {
    expect(wrap('short', 200, 10)).toEqual(['short']);
    expect(wrap('one\ntwo', 200, 10)).toEqual(['one', 'two']);
    const long = wrap('word '.repeat(40).trim(), 120, 10);
    expect(long.length).toBeGreaterThan(3);
    const cut = wrap('x'.repeat(200), 50, 10);
    expect(cut.length).toBeGreaterThan(3);
    expect(cut.join('')).toBe('x'.repeat(200));
  });
});
