import { describe, it, expect } from 'vitest';
import { templates } from '../templates.js';
import type { PostEntryInput } from '../ledger.service.js';

/**
 * Posting schemes S1–S5 (docs/posting-schemes.md).
 * Invariant I1: SUM(debits) === SUM(credits) PER ASSET, for every entry.
 */
function balancePerAsset(entry: PostEntryInput): Map<string, bigint> {
  const m = new Map<string, bigint>();
  for (const p of entry.postings) {
    const delta = p.direction === 'DR' ? p.amountMinor : -p.amountMinor;
    m.set(p.account.asset, (m.get(p.account.asset) ?? 0n) + delta);
  }
  return m;
}

function expectBalanced(entry: PostEntryInput) {
  for (const [asset, sum] of balancePerAsset(entry)) {
    expect(sum, `entry "${entry.type}" unbalanced for ${asset}`).toBe(0n);
  }
  expect(entry.postings.length).toBeGreaterThanOrEqual(2); // I3
  for (const p of entry.postings) {
    expect(p.amountMinor > 0n, 'amounts must be positive (I2)').toBe(true);
  }
  expect(entry.idempotencyKey.length).toBeGreaterThanOrEqual(8); // I5
}

describe('S1 — demo funding', () => {
  const e = templates.demoFunding('u1', 'USD', 1_000_000n, 'demo-funding:u1:USD');

  it('is balanced, positive, idempotent-keyed', () => expectBalanced(e));

  it('debits treasury and credits the user', () => {
    const dr = e.postings.find((p) => p.direction === 'DR')!;
    const cr = e.postings.find((p) => p.direction === 'CR')!;
    expect(dr.account.code).toBe('EQUITY:SYSTEM:DEMO_TREASURY:USD');
    expect(cr.account.code).toBe('LIABILITY:USER:u1:USD:AVAILABLE');
    expect(cr.amountMinor).toBe(1_000_000n);
  });

  it('uses a per-user-per-asset key so a grant can never double', () => {
    const again = templates.demoFunding('u1', 'USD', 1_000_000n, 'demo-funding:u1:USD');
    expect(again.idempotencyKey).toBe(e.idempotencyKey);
  });
});

describe('S2 — internal P2P transfer', () => {
  it('is balanced with a fee (sender debit = receiver credit + fee)', () => {
    const e = templates.p2pTransfer('u1', 'u2', 'USDT', 100_000_000n, 100_000n, 'p2p-abc12345');
    expectBalanced(e);
    const cr = e.postings.filter((p) => p.direction === 'CR');
    expect(cr).toHaveLength(2);
    expect(cr.find((p) => p.account.code.includes('u2'))!.amountMinor).toBe(99_900_000n);
    expect(cr.find((p) => p.account.code.includes('FEES:P2P'))!.amountMinor).toBe(100_000n);
  });

  it('omits the fee posting when the fee is zero', () => {
    const e = templates.p2pTransfer('u1', 'u2', 'USDT', 100_000_000n, 0n, 'p2p-nofee123');
    expectBalanced(e);
    expect(e.postings).toHaveLength(2);
  });

  // Regression: a fee that consumes the whole transfer would create a
  // zero-amount posting, violating I2. Found by the property test below.
  it('refuses a fee greater than or equal to the amount', () => {
    expect(() => templates.p2pTransfer('u1', 'u2', 'USDT', 100n, 100n, 'p2p-badfee12')).toThrow(/less than amount/);
    expect(() => templates.p2pTransfer('u1', 'u2', 'USDT', 100n, 150n, 'p2p-badfee12')).toThrow();
  });
});

describe('S3 — FX conversion (two legs, one per asset)', () => {
  const [out, inn] = templates.fxConvert(
    'u1', 'USD', 'PKR', 10_000n, 2_785_000n, 13_925n, 'conv-abc12345', 'quote-1',
  );

  it('produces two entries that each balance within their own asset', () => {
    expectBalanced(out);
    expectBalanced(inn);
  });

  it('debits the user in the source asset only', () => {
    expect(out.postings.every((p) => p.account.asset === 'USD')).toBe(true);
    const dr = out.postings.find((p) => p.direction === 'DR')!;
    expect(dr.account.code).toBe('LIABILITY:USER:u1:USD:AVAILABLE');
    expect(dr.amountMinor).toBe(10_000n);
  });

  it('credits the user net of spread and books the spread as income', () => {
    const userCr = inn.postings.find((p) => p.account.code.includes('USER:u1'))!;
    const feeCr = inn.postings.find((p) => p.account.code.includes('FEES:FX'))!;
    expect(userCr.amountMinor).toBe(2_785_000n - 13_925n);
    expect(feeCr.amountMinor).toBe(13_925n);
    // user + fee must equal the gross debited from clearing
    expect(userCr.amountMinor + feeCr.amountMinor).toBe(2_785_000n);
  });

  it('uses distinct idempotency keys per leg', () => {
    expect(out.idempotencyKey).not.toBe(inn.idempotencyKey);
    expect(out.idempotencyKey).toContain(':out');
    expect(inn.idempotencyKey).toContain(':in');
  });

  it('refuses a spread that would swallow the entire proceeds', () => {
    expect(() =>
      templates.fxConvert('u1', 'USD', 'PKR', 10_000n, 100n, 100n, 'conv-badfee1', 'q'),
    ).toThrow(/less than gross/);
  });
});

describe('S4 — standalone fee', () => {
  it('moves value from the user to fee income', () => {
    const e = templates.fee('u1', 'WITHDRAWAL', 'USDT', 1_000_000n, 'fee-abc12345');
    expectBalanced(e);
    expect(e.postings.find((p) => p.direction === 'CR')!.account.code)
      .toBe('INCOME:SYSTEM:FEES:WITHDRAWAL:USDT');
  });
});

describe('S5 — hold / release', () => {
  it('hold moves AVAILABLE → HELD without changing net worth', () => {
    const e = templates.hold('u1', 'USDT', 50_000_000n, 'hold-abc12345', 'order-9');
    expectBalanced(e);
    expect(e.postings.find((p) => p.direction === 'DR')!.account.code).toContain(':AVAILABLE');
    expect(e.postings.find((p) => p.direction === 'CR')!.account.code).toContain(':HELD');
  });

  it('release is the exact inverse of hold', () => {
    const h = templates.hold('u1', 'USDT', 50_000_000n, 'hold-abc12345');
    const r = templates.release('u1', 'USDT', 50_000_000n, 'rel-abc12345');
    expectBalanced(r);
    expect(r.postings.find((p) => p.direction === 'DR')!.account.code)
      .toBe(h.postings.find((p) => p.direction === 'CR')!.account.code);
    expect(r.postings.find((p) => p.direction === 'CR')!.account.code)
      .toBe(h.postings.find((p) => p.direction === 'DR')!.account.code);
  });

  it('a hold followed by a release is a no-op on the user net position', () => {
    const legs = [
      ...templates.hold('u1', 'USDT', 50_000_000n, 'hold-abc12345').postings,
      ...templates.release('u1', 'USDT', 50_000_000n, 'rel-abc12345').postings,
    ];
    const net = legs.reduce(
      (acc, p) => acc + (p.direction === 'CR' ? p.amountMinor : -p.amountMinor), 0n,
    );
    expect(net).toBe(0n);
  });
});

describe('property: every template is balanced for random amounts', () => {
  it('holds across 500 randomized cases', () => {
    for (let i = 0; i < 500; i++) {
      const amt = BigInt(100 + Math.floor(Math.random() * 1_000_000_000));
      // fee is always a strict fraction of the amount (guard tested separately)
      const fee = amt / BigInt(2 + Math.floor(Math.random() * 100));
      expectBalanced(templates.demoFunding('u', 'USD', amt, `k-demo-${i}-xxxxxxx`));
      expectBalanced(templates.p2pTransfer('a', 'b', 'USDT', amt, fee, `k-p2p-${i}-xxxxxxx`));
      expectBalanced(templates.fee('u', 'FX', 'USD', amt, `k-fee-${i}-xxxxxxx`));
      expectBalanced(templates.hold('u', 'BTC', amt, `k-hold-${i}-xxxxxxx`));
      expectBalanced(templates.release('u', 'BTC', amt, `k-rel-${i}-xxxxxxx`));
      const [o, n] = templates.fxConvert('u', 'USD', 'PKR', amt, amt * 278n, fee, `k-fx-${i}-xxxxxxx`, 'q');
      expectBalanced(o);
      expectBalanced(n);
    }
  });
});
