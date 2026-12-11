import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '@finfusion/dto';
import { parsePeriod, percent, rateLabel, type Statement } from '../statements.service.js';
import { csvCell } from '../settlement.service.js';
import { renderStatementPdf } from '../statement-pdf.js';
import { settlementView, withdrawalView, debtView } from '../views.js';
import { SettlementsController, sendCsv } from '../settlement.controller.js';

describe('statement arithmetic and words', () => {
  it('says a rate the way a price list does', () => {
    expect([percent(0), percent(150), percent(290), percent(1250), percent(1600), percent(1)]).toEqual(['0%', '1.5%', '2.9%', '12.5%', '16%', '0.01%']);
    expect(rateLabel('wallet', 2)).toBe('1.5%');
    expect(rateLabel('card', 2)).toBe('2.9% + 0.30');
    expect(rateLabel('card', 0)).toBe('2.9% + 0');
  });

  it('defaults to this month so far, and reads days as UTC calendar days', () => {
    const now = new Date('2026-10-10T12:00:00Z');
    expect(parsePeriod({}, now)).toEqual({ from: '2026-10-01', to: '2026-10-10' });
    expect(parsePeriod({ from: '2026-01-01', to: '2026-12-31' }, now)).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(() => parsePeriod({ from: '01/10/2026' }, now)).toThrow(DomainError);
  });

  it('neutralises a formula in a CSV cell, and quotes what would break the row', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-12.50')).toBe('-12.50');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('plain')).toBe('plain');
  });
});

describe('the statement PDF', () => {
  const currency = (asset: string) => ({
    asset,
    sales: {
      payments: 2,
      gross: '200.00',
      byMethod: [
        { method: 'wallet' as const, rate: '1.5%', payments: 1, gross: '100.00', fees: '1.50' },
        { method: 'card' as const, rate: '2.9% + 0.30', payments: 1, gross: '100.00', fees: '3.20' },
      ],
    },
    refunds: { count: 1, amount: '40.00', feesReturned: '0.60' },
    fees: { charged: '4.70', returned: '0.60', net: '4.10' },
    reserve: { held: '20.00', released: '0.00' },
    settlements: { runs: 1, settled: '139.90', recovered: '0.00', reserveReleased: '0.00', net: '139.90' },
    withdrawals: { count: 1, amount: '100.00' },
    vat: {
      invoiced: { invoices: 1, byRate: [{ rate: '16%', taxable: '400.00', tax: '64.00' }], taxable: '400.00', tax: '64.00' },
      otherSales: { payments: 2, gross: '200.00' },
      platformFees: { net: '4.10', taxItemised: '0.00' },
    },
  });
  const statement = (n: number, mode: 'live' | 'test' = 'live'): Statement => ({
    object: 'statement',
    mode,
    period: { from: '2026-10-01', to: '2026-10-10' },
    business: { name: 'Chai & Co', legalName: 'Chai and Company (Pvt) Ltd', vatNumber: 'NTN 1', country: 'PK' },
    currencies: Array.from({ length: n }, (_, i) => currency(['USD', 'EUR', 'PKR', 'GBP', 'AED'][i % 5])),
    generatedAt: '2026-10-10T12:00:00.000Z',
  });

  it('is a PDF, flows onto more pages for more currencies, and says when it is a test', () => {
    const one = renderStatementPdf(statement(1));
    const many = renderStatementPdf(statement(5));
    const empty = renderStatementPdf({ ...statement(0), mode: 'test' });
    for (const pdf of [one, many, empty]) expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const pages = (b: Buffer) => (b.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
    expect(pages(many)).toBeGreaterThan(pages(one));
    expect(empty.toString('latin1')).toContain('TEST MODE');
  });
});

describe('views', () => {
  it('state a run in major units and say when the clock is the sandbox’s', () => {
    const now = new Date('2026-10-10T12:00:00Z');
    const v = settlementView(
      {
        id: 's1',
        merchantId: 'm',
        mode: 'live',
        asset: 'USD',
        runDay: '29000000',
        trigger: 'schedule',
        status: 'completed',
        paymentCount: 2,
        releaseCount: 0,
        grossMinor: '20000',
        feesMinor: '470',
        reserveHeldMinor: '2000',
        adjustmentsMinor: '0',
        settledMinor: '17530',
        recoveredLossesMinor: '2000',
        recoveredFeesMinor: '1500',
        reserveReleasedMinor: '0',
        netMinor: '14030',
        entryId: 'e1',
        daySeconds: 60,
        attempts: 0,
        nextAttemptAt: null,
        lastError: null,
        createdAt: now,
        completedAt: now,
      },
      2,
    );
    expect(v).toMatchObject({ runDate: new Date(29_000_000 * 60_000).toISOString(), recovered: { total: '35.00' }, net: '140.30', accelerated: true });
    expect(
      withdrawalView(
        {
          id: 'w',
          merchantId: 'm',
          mode: 'live',
          asset: 'USD',
          amountMinor: '5000',
          ownerUserId: 'o',
          requestedBy: 'o',
          status: 'failed',
          entryId: null,
          failureCode: 'insufficient_balance',
          failureMessage: 'moved',
          customerSide: 'none',
          attempts: 0,
          nextAttemptAt: null,
          createdAt: now,
          completedAt: null,
        },
        2,
      ),
    ).toMatchObject({ amount: '50.00', failure: { code: 'insufficient_balance' }, destination: 'owner_wallet' });
    expect(
      debtView(
        { id: 'd', merchantId: 'm', mode: 'live', asset: 'USD', kind: 'dispute_loss', sourceId: 'x', amountMinor: '10000', recoveredMinor: '8850', createdAt: now, recoveredAt: null },
        2,
      ),
    ).toMatchObject({ outstanding: '11.50', recovered: '88.50' });
  });
});

describe('the portal controller', () => {
  const merchant = { id: 'm1' };
  const make = () => {
    const access = { require: vi.fn().mockResolvedValue({ merchant }), requireActive: vi.fn().mockResolvedValue({ merchant }) };
    const settlement = { balance: vi.fn(), list: vi.fn(), get: vi.fn(), testRun: vi.fn(), exportCsv: vi.fn().mockResolvedValue({ body: 'a,b\r\n', filename: 'x.csv' }) };
    const withdrawals = { create: vi.fn().mockResolvedValue({ id: 'w' }), list: vi.fn() };
    const statements = { statement: vi.fn(), csv: vi.fn().mockResolvedValue({ body: 'x', filename: 's.csv' }), pdf: vi.fn().mockResolvedValue({ body: Buffer.from('%PDF-'), filename: 's.pdf', etag: '"e"' }) };
    const idempotency = { run: vi.fn((_s, _k, _b, work: () => Promise<unknown>) => work()) };
    const ctl = new SettlementsController(access as never, settlement as never, withdrawals as never, statements as never, idempotency as never);
    return { ctl, access, withdrawals, statements, idempotency };
  };
  const headers = () => {
    const set = vi.fn();
    return { res: { set }, set };
  };

  it('asks for step-up before claiming an idempotency key, so a retry after confirming is not refused again', async () => {
    const { ctl, idempotency, withdrawals, access } = make();
    await expect(ctl.withdraw({ sub: 'u1', stepUp: false }, 'm1', 'key-12345678', { asset: 'USD', amount: '1.00' })).rejects.toMatchObject({ code: 'step_up_required' });
    expect(idempotency.run).not.toHaveBeenCalled();
    expect(access.requireActive).toHaveBeenCalledWith('m1', 'u1', 'balance:withdraw');
    await ctl.withdraw({ sub: 'u1', stepUp: true }, 'm1', 'key-12345678', { asset: 'USD', amount: '1.00' });
    expect(idempotency.run).toHaveBeenCalledWith({ merchantId: 'm1', mode: 'live', route: 'withdrawals.create' }, 'key-12345678', expect.anything(), expect.any(Function), { required: true });
    expect(withdrawals.create).toHaveBeenCalledWith(merchant, { userId: 'u1', stepUp: true }, { asset: 'USD', amount: '1.00' });
  });

  it('exports CSV (with a BOM, for Urdu in a spreadsheet) or PDF, and refuses any other format', async () => {
    const { ctl, statements } = make();
    const a = headers();
    await ctl.exportStatement({ sub: 'u1' }, 'm1', a.res, 'live', undefined);
    expect(statements.csv).toHaveBeenCalled();
    expect(a.set).toHaveBeenCalledWith(expect.objectContaining({ 'content-type': 'text/csv; charset=utf-8' }));
    const b = headers();
    await ctl.exportStatement({ sub: 'u1' }, 'm1', b.res, 'live', 'pdf');
    expect(b.set).toHaveBeenCalledWith(expect.objectContaining({ 'content-type': 'application/pdf' }));
    await expect(ctl.exportStatement({ sub: 'u1' }, 'm1', headers().res, 'live', 'xlsx')).rejects.toMatchObject({ details: [{ field: 'format', issue: 'malformed' }] });

    const c = headers();
    const file = sendCsv(c.res, { body: 'ok', filename: 'f.csv' });
    expect(file).toBeDefined();
    expect(c.set).toHaveBeenCalledWith(expect.objectContaining({ 'content-length': '5' }));
  });
});
