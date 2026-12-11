import { describe, expect, it } from 'vitest';
import { chargeable, cleanAmount, dayWindow, localYmd, pressKey, salesCsv, totalsByCurrency } from '../pos';

const type = (keys: string[]) => keys.reduce(pressKey, '');

describe('the till keypad', () => {
  it('builds an amount key by key', () => {
    expect(type(['1', '2', '.', '5', '0'])).toBe('12.50');
    expect(type(['.', '5'])).toBe('0.5');
  });

  it('allows one point and two decimals', () => {
    expect(type(['1', '.', '.', '2', '3', '4'])).toBe('1.23');
  });

  it('drops a leading zero and caps the whole part at nine digits', () => {
    expect(type(['0', '0', '7'])).toBe('7');
    expect(type(Array.from({ length: 12 }, () => '9'))).toBe('999999999');
  });

  it('deletes the last key, and ignores anything else', () => {
    expect(type(['4', '2', 'back'])).toBe('4');
    expect(type(['back'])).toBe('');
    expect(type(['x', '1'])).toBe('1');
  });

  it('cleans what is typed or pasted the same way', () => {
    expect(cleanAmount('Rs 1,250.755')).toBe('1250.75');
    expect(cleanAmount('0012..5')).toBe('12.5');
    expect(cleanAmount('')).toBe('');
  });

  it('charges only an amount above zero', () => {
    expect(chargeable('12.50')).toBe(true);
    expect(chargeable('0.01')).toBe(true);
    expect(chargeable('0')).toBe(false);
    expect(chargeable('0.00')).toBe(false);
    expect(chargeable('1.')).toBe(false);
    expect(chargeable('')).toBe(false);
  });
});

const sale = (over: Partial<Parameters<typeof totalsByCurrency>[0][number]>) => ({
  status: 'succeeded' as const,
  asset: 'PKR',
  amount: '100.00',
  fee: '1.50',
  reserve: '9.85',
  net: '88.65',
  refunded: '0.00',
  ...over,
});

describe('the day close', () => {
  it('is the local day, asked of the API as the UTC days it touches', () => {
    const w = dayWindow('2026-10-16');
    expect(w.end - w.start).toBeGreaterThanOrEqual(23 * 3600_000);
    expect(w.end - w.start).toBeLessThanOrEqual(25 * 3600_000);
    expect(localYmd(new Date(w.start))).toBe('2026-10-16');
    expect(localYmd(new Date(w.end - 1))).toBe('2026-10-16');
    // Whatever the machine's zone, the UTC days asked for cover the whole local day.
    expect(Date.parse(`${w.from}T00:00:00Z`)).toBeLessThanOrEqual(w.start);
    expect(Date.parse(`${w.to}T00:00:00Z`) + 86_400_000).toBeGreaterThanOrEqual(w.end);
  });

  it('totals paid sales per currency, exactly, and leaves failures out', () => {
    const totals = totalsByCurrency([
      sale({}),
      sale({ amount: '0.10', fee: '0.00', reserve: '0.01', net: '0.09' }),
      sale({ amount: '0.20', fee: '0.00', reserve: '0.02', net: '0.18', refunded: '0.20' }),
      sale({ status: 'failed', amount: '999.00' }),
      sale({ asset: 'USD', amount: '5.00', fee: '0.45', reserve: '0.46', net: '4.09' }),
    ]);
    expect(totals).toEqual([
      { asset: 'PKR', sales: 3, gross: '100.30', fees: '1.50', reserve: '9.88', net: '88.92', refunded: '0.20' },
      { asset: 'USD', sales: 1, gross: '5.00', fees: '0.45', reserve: '0.46', net: '4.09', refunded: '0.00' },
    ]);
    expect(totalsByCurrency([sale({ status: 'failed' })])).toEqual([]);
  });

  it('writes the CSV with quoting, and a till reference cannot become a formula', () => {
    const csv = salesCsv([
      {
        ...sale({}),
        createdAt: '2026-10-16T10:00:00.000Z',
        id: 'p1',
        orderReference: '=HYPERLINK("x")',
        method: 'card',
        card: { last4: '4242', scheme: 'visa', threeDs: false },
      },
      { ...sale({}), createdAt: '2026-10-16T11:00:00.000Z', id: 'p2', orderReference: 'TILL, 7', method: 'wallet', card: null },
    ]);
    const lines = csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe('time,payment_id,till_reference,status,method,card_last4,currency,amount,fee,reserve,net,refunded');
    expect(lines[1]).toBe(`2026-10-16T10:00:00.000Z,p1,"'=HYPERLINK(""x"")",succeeded,card,4242,PKR,100.00,1.50,9.85,88.65,0.00`);
    expect(lines[2]).toBe('2026-10-16T11:00:00.000Z,p2,"TILL, 7",succeeded,wallet,,PKR,100.00,1.50,9.85,88.65,0.00');
  });
});
