import { describe, expect, it } from 'vitest';
import { amountMinor, assetScale, formatMinor, priceInvoice, priceLine, quantityMilli, rateBps } from '../invoice-math';

const line = (over: Partial<{ description: string; quantity: string; unitAmount: string; taxRate: string }> = {}) => ({
  description: 'Logo design',
  quantity: '1',
  unitAmount: '120.00',
  taxRate: '',
  ...over,
});

describe('invoice math, as the merchant service does it', () => {
  it('reads quantities in thousandths and rates in basis points', () => {
    expect(quantityMilli('1.5')).toBe(1500n);
    expect(quantityMilli('')).toBe(1000n);
    expect(quantityMilli('0')).toBeNull();
    expect(quantityMilli('1.2345')).toBeNull();
    expect(quantityMilli('100001')).toBeNull();
    expect(rateBps('17')).toBe(1700);
    expect(rateBps('16.5')).toBe(1650);
    expect(rateBps('')).toBe(0);
    expect(rateBps('100.01')).toBeNull();
    expect(rateBps('101')).toBeNull();
  });

  it('respects the currency’s places', () => {
    expect(assetScale('PKR')).toBe(2);
    expect(assetScale('JPY')).toBe(0);
    expect(assetScale('KWD')).toBe(3);
    expect(amountMinor('12.5', 2)).toBe(1250n);
    expect(amountMinor('12.345', 2)).toBeNull();
    expect(amountMinor('1000', 0)).toBe(1000n);
    expect(amountMinor('0.00', 2)).toBeNull();
    expect(formatMinor(5n, 2)).toBe('0.05');
    expect(formatMinor(1234n, 3)).toBe('1.234');
    expect(formatMinor(77n, 0)).toBe('77');
  });

  it('rounds each line half-up, once for the subtotal and once for the tax', () => {
    // 3 × 33.33 at 17%: subtotal 99.99, tax 16.9983 → 17.00
    expect(priceLine(line({ quantity: '3', unitAmount: '33.33', taxRate: '17' }), 2)).toEqual({ problem: null, subtotal: 9999n, tax: 1700n });
    // 1.5 h × 0.05 = 0.075 → 0.08 (half-up)
    expect(priceLine(line({ quantity: '1.5', unitAmount: '0.05' }), 2)).toEqual({ problem: null, subtotal: 8n, tax: 0n });
    // 0.001 × 0.01 rounds to nothing, which the server refuses too
    expect(priceLine(line({ quantity: '0.001', unitAmount: '0.01' }), 2).problem).toBe('roundsToZero');
  });

  it('totals the lines, and says which line is wrong', () => {
    const p = priceInvoice([line({ quantity: '2', unitAmount: '100.00', taxRate: '16' }), line({ description: 'Hosting', unitAmount: '10.00' })], 'PKR');
    expect(p).toMatchObject({ subtotal: '210.00', tax: '32.00', total: '242.00', valid: true });
    expect(p.lines[0]).toEqual({ problem: null, subtotal: '200.00', tax: '32.00' });
    const bad = priceInvoice([line({ description: '  ' }), line({ unitAmount: 'abc' }), line({ taxRate: '200' })], 'PKR');
    expect(bad.valid).toBe(false);
    expect(bad.lines.map((l) => l.problem)).toEqual(['description', 'unitAmount', 'taxRate']);
    expect(priceInvoice([], 'PKR').valid).toBe(false);
  });
});
