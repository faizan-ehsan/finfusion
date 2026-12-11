import { describe, it, expect } from 'vitest';
import { coa, parseAccountCode } from '../coa.js';

/** Account-code grammar: TYPE:OWNER:ASSET[:SUB] (docs/chart-of-accounts.md) */
describe('chart of accounts — code builders', () => {
  it('builds user sub-accounts with the right type and owner', () => {
    const a = coa.user('u_123', 'USDT', 'AVAILABLE');
    expect(a.code).toBe('LIABILITY:USER:u_123:USDT:AVAILABLE');
    expect(a.type).toBe('LIABILITY');
    expect(a.ownerRef).toBe('u_123');
    expect(a.asset).toBe('USDT');
  });

  it('defaults to AVAILABLE and supports HELD / PENDING', () => {
    expect(coa.user('u1', 'USD').code).toBe('LIABILITY:USER:u1:USD:AVAILABLE');
    expect(coa.user('u1', 'USD', 'HELD').code).toBe('LIABILITY:USER:u1:USD:HELD');
    expect(coa.user('u1', 'USD', 'PENDING').code).toBe('LIABILITY:USER:u1:USD:PENDING');
  });

  it('builds system accounts with correct normal-balance types', () => {
    expect(coa.demoTreasury('USD').type).toBe('EQUITY');
    expect(coa.fees('FX', 'PKR').type).toBe('INCOME');
    expect(coa.clearing('FX', 'USD').type).toBe('ASSET');
    expect(coa.fees('FX', 'PKR').code).toBe('INCOME:SYSTEM:FEES:FX:PKR');
    expect(coa.clearing('FX', 'USD').code).toBe('ASSET:SYSTEM:CLEARING:FX:USD');
  });

  it('always encodes the asset as the field the ledger groups by', () => {
    for (const build of [
      coa.user('u1', 'BTC'),
      coa.demoTreasury('BTC'),
      coa.fees('P2P', 'BTC'),
      coa.clearing('FX', 'BTC'),
    ]) {
      expect(build.asset).toBe('BTC');
      expect(build.code).toContain('BTC');
    }
  });

  it('keeps codes unique across different users and assets', () => {
    const codes = new Set([
      coa.user('u1', 'USD').code,
      coa.user('u2', 'USD').code,
      coa.user('u1', 'PKR').code,
      coa.user('u1', 'USD', 'HELD').code,
    ]);
    expect(codes.size).toBe(4);
  });
});


describe('chart of accounts — parseAccountCode', () => {
  it('round-trips every builder', () => {
    const built = [
      coa.user('u_123', 'USDT', 'AVAILABLE'),
      coa.user('u_123', 'BTC', 'HELD'),
      coa.user('u_123', 'PKR', 'PENDING'),
      coa.demoTreasury('USD'),
      coa.fees('FX', 'PKR'),
      coa.clearing('P2P', 'USD'),
      coa.clearing('GUEST', 'USD'),
      coa.settlement('WIRE', 'USD'),
      coa.settlement('INSTANT', 'PKR'),
    ];
    for (const ref of built) {
      const parsed = parseAccountCode(ref.code);
      expect(parsed).toEqual(ref);
    }
  });

  it('extracts the asset from the correct segment for each shape', () => {
    // A mis-parsed asset would silently break the per-asset balance invariant,
    // so this is checked shape by shape rather than by a single rule.
    expect(parseAccountCode('LIABILITY:USER:u1:EUR:AVAILABLE').asset).toBe('EUR');
    expect(parseAccountCode('EQUITY:SYSTEM:DEMO_TREASURY:BTC').asset).toBe('BTC');
    expect(parseAccountCode('INCOME:SYSTEM:FEES:FX:PKR').asset).toBe('PKR');
    expect(parseAccountCode('ASSET:SYSTEM:CLEARING:P2P:USD').asset).toBe('USD');
    expect(parseAccountCode('ASSET:SYSTEM:SETTLEMENT:WIRE:USD').asset).toBe('USD');
  });

  it('keeps CLEARING and SETTLEMENT distinct', () => {
    // Clearing is an internal transient leg that nets to zero within one
    // operation; settlement is a real external position awaiting the
    // counterparty. Conflating them would make reconciliation meaningless.
    expect(coa.clearing('WIRE', 'USD').code).not.toBe(coa.settlement('WIRE', 'USD').code);
  });

  it('rejects an unknown account type', () => {
    expect(() => parseAccountCode('BOGUS:SYSTEM:FEES:FX:USD')).toThrow(/unknown account type/i);
  });

  it('rejects an unknown owner', () => {
    // `MERCHANT` was the example here until M06 made it a real owner (P6.0).
    // An owner no module has introduced yet keeps the test about what it says.
    expect(() => parseAccountCode('LIABILITY:VENDOR:v1:USD:AVAILABLE')).toThrow(/unknown owner/i);
  });

  it('accepts the four merchant buckets on the posting path, and nothing shaped like them (M06)', () => {
    // This service is where a merchant code arrives as a string from another
    // service, so the grammar is asserted here too, not only in ledger-kit.
    for (const sub of ['PENDING_SETTLEMENT', 'SETTLED', 'RESERVE', 'DISPUTED']) {
      expect(parseAccountCode(`LIABILITY:MERCHANT:m1:USD:${sub}`)).toMatchObject({ type: 'LIABILITY', ownerRef: 'm1', asset: 'USD' });
    }
    expect(() => parseAccountCode('LIABILITY:MERCHANT:m1:USD')).toThrow(/merchant accounts are/i);
    expect(() => parseAccountCode('LIABILITY:MERCHANT:m1:USD:AVAILABLE')).toThrow(/unknown merchant sub-account/i);
    expect(() => parseAccountCode('ASSET:MERCHANT:m1:USD:SETTLED')).toThrow(/liabilities/i);
  });

  it('rejects an unknown user sub-account', () => {
    expect(() => parseAccountCode('LIABILITY:USER:u1:USD:LOCKED')).toThrow(/unknown sub-account/i);
  });

  it('rejects a user account with the wrong number of segments', () => {
    expect(() => parseAccountCode('LIABILITY:USER:u1:USD')).toThrow();
    expect(() => parseAccountCode('LIABILITY:USER:u1:USD:AVAILABLE:EXTRA')).toThrow();
  });

  it('rejects codes that are too short to name an asset', () => {
    expect(() => parseAccountCode('EQUITY:SYSTEM:USD')).toThrow(/at least/i);
  });
});
