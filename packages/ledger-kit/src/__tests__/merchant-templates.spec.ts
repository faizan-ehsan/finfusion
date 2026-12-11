import { describe, expect, it } from 'vitest';
import {
  assertBalanced,
  cardTemplates,
  coa,
  merchantIdem,
  merchantTemplates,
  parseAccountCode,
  type LedgerEntryInput,
} from '../index.js';

/**
 * The merchant schemes S21–S30, checked against the worked numbers in
 * `docs/posting-schemes.md` §3f — to the cent, leg by leg.
 *
 * §3f was written before these templates, so this file is the proof that the
 * code describes the money the document describes. If a leg changes here, the
 * document is wrong or the code is, and the test says which leg.
 */

const M = 'm1';
const C = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';

/** `{ accountCode: 'DR 1234' }` — the whole entry at a glance, order-independent. */
function legsOf(entry: LedgerEntryInput): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of entry.postings) out[p.account.code] = `${p.direction} ${p.amountMinor}`;
  return out;
}

const pending = (m = M) => coa.merchant(m, 'USD', 'PENDING_SETTLEMENT').code;
const settled = (m = M) => coa.merchant(m, 'USD', 'SETTLED').code;
const reserve = (m = M) => coa.merchant(m, 'USD', 'RESERVE').code;
const disputed = (m = M) => coa.merchant(m, 'USD', 'DISPUTED').code;
const fees = coa.fees('MERCHANT', 'USD').code;
const cardNet = coa.settlement('CARD', 'USD').code;
const customer = coa.user(C, 'USD', 'AVAILABLE').code;

describe('§3f worked numbers', () => {
  it('S21 — a 100.00 wallet payment: 1.50 fee, 10.00 reserve, 88.50 pending', () => {
    const e = merchantTemplates.paymentFromWallet({
      paymentId: 'p1',
      merchantId: M,
      customerId: C,
      asset: 'USD',
      grossMinor: 100_00n,
      feeMinor: 1_50n,
      reserveMinor: 10_00n,
    });
    expect(legsOf(e)).toEqual({
      [customer]: 'DR 10000',
      [pending()]: 'CR 8850',
      [reserve()]: 'CR 1000',
      [fees]: 'CR 150',
    });
    expect(e.idempotencyKey).toBe(merchantIdem.payment('p1'));
  });

  it('S22 — a 100.00 card payment: 3.20 fee (2.90 + 0.30), 86.80 pending, from the card network', () => {
    const e = merchantTemplates.paymentByCard({
      paymentId: 'p2',
      merchantId: M,
      captureId: 'cap',
      asset: 'USD',
      grossMinor: 100_00n,
      feeMinor: 3_20n,
      reserveMinor: 10_00n,
    });
    expect(legsOf(e)).toEqual({
      [cardNet]: 'DR 10000',
      [pending()]: 'CR 8680',
      [reserve()]: 'CR 1000',
      [fees]: 'CR 320',
    });
  });

  it('S17 + S22 net the card network position to zero on an on-us payment', () => {
    const capture = cardTemplates.capture(C, 'USD', 100_00n, 'cap', 'auth');
    const acquire = merchantTemplates.paymentByCard({
      paymentId: 'p2',
      merchantId: M,
      captureId: 'cap',
      asset: 'USD',
      grossMinor: 100_00n,
      feeMinor: 3_20n,
      reserveMinor: 10_00n,
    });
    let net = 0n;
    for (const p of [...capture.postings, ...acquire.postings]) {
      if (p.account.code !== cardNet) continue;
      net += p.direction === 'DR' ? p.amountMinor : -p.amountMinor;
    }
    expect(net).toBe(0n);
  });

  it('S23 — plain settlement moves pending to settled', () => {
    const e = merchantTemplates.settle({ settlementId: 's1', merchantId: M, asset: 'USD', amountMinor: 88_50n });
    expect(legsOf(e)).toEqual({ [pending()]: 'DR 8850', [settled()]: 'CR 8850' });
  });

  it('S23 — settlement repays a debt first: 20.00 loss and 15.00 fee out of 88.50', () => {
    const e = merchantTemplates.settle({
      settlementId: 's2',
      merchantId: M,
      asset: 'USD',
      amountMinor: 88_50n,
      recoverLossesMinor: 20_00n,
      recoverFeesMinor: 15_00n,
    });
    expect(legsOf(e)).toEqual({
      [pending()]: 'DR 8850',
      [coa.losses('DISPUTES', 'USD').code]: 'CR 2000',
      [fees]: 'CR 1500',
      [settled()]: 'CR 5350',
    });
  });

  it('S24 — a reserve release', () => {
    const e = merchantTemplates.releaseReserve({ paymentId: 'p1', merchantId: M, asset: 'USD', amountMinor: 10_00n });
    expect(legsOf(e)).toEqual({ [reserve()]: 'DR 1000', [settled()]: 'CR 1000' });
  });

  it('S25 — a 40.00 refund returns 0.60 of fee and draws 4.00 reserve and 35.40 pending', () => {
    const e = merchantTemplates.refund({
      refundId: 'r1',
      paymentId: 'p1',
      merchantId: M,
      asset: 'USD',
      amountMinor: 40_00n,
      feeBackMinor: 60n,
      split: { reserveMinor: 4_00n, pendingMinor: 35_40n, settledMinor: 0n },
      to: { kind: 'wallet', userId: C },
    });
    expect(legsOf(e)).toEqual({
      [fees]: 'DR 60',
      [reserve()]: 'DR 400',
      [pending()]: 'DR 3540',
      [customer]: 'CR 4000',
    });
  });

  it('S25 — a card refund credits the network, not the cardholder', () => {
    const e = merchantTemplates.refund({
      refundId: 'r2',
      paymentId: 'p2',
      merchantId: M,
      asset: 'USD',
      amountMinor: 100_00n,
      feeBackMinor: 3_20n,
      split: { reserveMinor: 10_00n, pendingMinor: 86_80n, settledMinor: 0n },
      to: { kind: 'card' },
    });
    expect(legsOf(e)[cardNet]).toBe('CR 10000');
    expect(legsOf(e)[customer]).toBeUndefined();
  });

  it('S25r — a card refund the network refused is S25 exactly undone, leg by leg', () => {
    const input = {
      refundId: 'r3',
      paymentId: 'p3',
      merchantId: M,
      asset: 'USD',
      amountMinor: 40_00n,
      feeBackMinor: 1_28n,
      split: { reserveMinor: 4_00n, pendingMinor: 30_00n, settledMinor: 4_72n },
    };
    const refund = legsOf(merchantTemplates.refund({ ...input, to: { kind: 'card' } }));
    const reversal = merchantTemplates.refundReversal(input);
    const undone = legsOf(reversal);
    expect(Object.keys(undone).sort()).toEqual(Object.keys(refund).sort());
    for (const [code, leg] of Object.entries(refund)) {
      const [dir, amount] = leg.split(' ');
      expect(undone[code], code).toBe(`${dir === 'DR' ? 'CR' : 'DR'} ${amount}`);
    }
    expect(reversal.idempotencyKey).toBe(merchantIdem.refundReversal('r3'));
    expect(reversal.idempotencyKey).not.toBe(merchantIdem.refund('r3'));
    expect(() =>
      merchantTemplates.refundReversal({ ...input, split: { ...input.split, settledMinor: 1n } }),
    ).toThrow(/must equal the refund/);
  });

  it('S26 — freezing a settled 100.00 dispute takes 98.50 (fee excluded) from reserve and settled', () => {
    const e = merchantTemplates.disputeFreeze({
      disputeId: 'd1',
      merchantId: M,
      asset: 'USD',
      split: { reserveMinor: 10_00n, pendingMinor: 0n, settledMinor: 88_50n },
    });
    expect(legsOf(e)).toEqual({ [reserve()]: 'DR 1000', [settled()]: 'DR 8850', [disputed()]: 'CR 9850' });
  });

  it('S27 — a won dispute returns exactly what S26 took, to the same buckets', () => {
    const split = { reserveMinor: 10_00n, pendingMinor: 5_00n, settledMinor: 83_50n };
    const freeze = legsOf(merchantTemplates.disputeFreeze({ disputeId: 'd1', merchantId: M, asset: 'USD', split }));
    const release = legsOf(merchantTemplates.disputeRelease({ disputeId: 'd1', merchantId: M, asset: 'USD', split }));
    for (const [code, leg] of Object.entries(freeze)) {
      const [dir, amount] = leg.split(' ');
      expect(release[code], code).toBe(`${dir === 'DR' ? 'CR' : 'DR'} ${amount}`);
    }
  });

  it('S28 — a lost dispute repays 100.00: 98.50 frozen + 1.50 fee back, then a 15.00 dispute fee', () => {
    const loss = merchantTemplates.disputeLoss({
      disputeId: 'd1',
      merchantId: M,
      asset: 'USD',
      frozenMinor: 98_50n,
      feeBackMinor: 1_50n,
      shortfallMinor: 0n,
      to: { kind: 'wallet', userId: C },
    });
    expect(legsOf(loss)).toEqual({ [disputed()]: 'DR 9850', [fees]: 'DR 150', [customer]: 'CR 10000' });

    const fee = merchantTemplates.disputeFee({ disputeId: 'd1', merchantId: M, asset: 'USD', amountMinor: 15_00n });
    expect(legsOf(fee)).toEqual({ [settled()]: 'DR 1500', [fees]: 'CR 1500' });
    expect(loss.idempotencyKey).not.toBe(fee.idempotencyKey);
  });

  it('S28 — a shortfall is paid from platform losses so the customer is whole regardless', () => {
    const e = merchantTemplates.disputeLoss({
      disputeId: 'd2',
      merchantId: M,
      asset: 'USD',
      frozenMinor: 78_50n,
      feeBackMinor: 1_50n,
      shortfallMinor: 20_00n,
      to: { kind: 'wallet', userId: C },
    });
    expect(legsOf(e)[coa.losses('DISPUTES', 'USD').code]).toBe('DR 2000');
    expect(legsOf(e)[customer]).toBe('CR 10000');
  });

  it('S29 — a withdrawal to the owner', () => {
    const e = merchantTemplates.withdraw({
      withdrawalId: 'w1',
      merchantId: M,
      ownerUserId: OWNER,
      asset: 'USD',
      amountMinor: 500_00n,
    });
    expect(legsOf(e)).toEqual({ [settled()]: 'DR 50000', [coa.user(OWNER, 'USD', 'AVAILABLE').code]: 'CR 50000' });
  });

  it('S30 — a reversed chargeback: what the cardholder can cover, the rest from losses', () => {
    const e = cardTemplates.chargebackReversal(C, 'USD', 60_00n, 40_00n, 'cb1');
    expect(legsOf(e)).toEqual({
      [customer]: 'DR 6000',
      [coa.losses('CHARGEBACKS', 'USD').code]: 'DR 4000',
      [cardNet]: 'CR 10000',
    });
  });
});

describe('every merchant entry balances and names only parseable accounts', () => {
  const all: Array<[string, () => LedgerEntryInput]> = [
    ['S21', () => merchantTemplates.paymentFromWallet({ paymentId: 'p', merchantId: M, customerId: C, asset: 'USD', grossMinor: 50n, feeMinor: 1n, reserveMinor: 5n })],
    ['S22', () => merchantTemplates.paymentByCard({ paymentId: 'p', merchantId: M, captureId: 'c', asset: 'USD', grossMinor: 50n, feeMinor: 31n, reserveMinor: 5n })],
    ['S23', () => merchantTemplates.settle({ settlementId: 's', merchantId: M, asset: 'USD', amountMinor: 1n })],
    ['S24', () => merchantTemplates.releaseReserve({ paymentId: 'p', merchantId: M, asset: 'USD', amountMinor: 1n })],
    ['S25r', () => merchantTemplates.refundReversal({ refundId: 'r', paymentId: 'p', merchantId: M, asset: 'USD', amountMinor: 4n, feeBackMinor: 1n, split: { reserveMinor: 1n, pendingMinor: 1n, settledMinor: 1n } })],
    ['S26', () => merchantTemplates.disputeFreeze({ disputeId: 'd', merchantId: M, asset: 'USD', split: { reserveMinor: 1n, pendingMinor: 1n, settledMinor: 1n } })],
    ['S29', () => merchantTemplates.withdraw({ withdrawalId: 'w', merchantId: M, ownerUserId: OWNER, asset: 'USD', amountMinor: 1n })],
  ];
  it.each(all)('%s', (_n, build) => {
    const e = build();
    expect(() => assertBalanced(e)).not.toThrow();
    for (const p of e.postings) {
      expect(() => parseAccountCode(p.account.code), p.account.code).not.toThrow();
      expect(p.amountMinor > 0n, `${p.account.code} is a zero leg`).toBe(true);
    }
  });
});

describe('the templates refuse what the ledger would', () => {
  it('omits a zero fee or reserve leg instead of posting zero (I2)', () => {
    const e = merchantTemplates.paymentFromWallet({ paymentId: 'p', merchantId: M, customerId: C, asset: 'USD', grossMinor: 1n, feeMinor: 0n, reserveMinor: 0n });
    expect(e.postings).toHaveLength(2);
  });

  it('refuses fee + reserve above the gross', () => {
    expect(() =>
      merchantTemplates.paymentFromWallet({ paymentId: 'p', merchantId: M, customerId: C, asset: 'USD', grossMinor: 10n, feeMinor: 8n, reserveMinor: 3n }),
    ).toThrow(/exceed/);
  });

  it('refuses a refund whose split does not add up', () => {
    expect(() =>
      merchantTemplates.refund({
        refundId: 'r',
        paymentId: 'p',
        merchantId: M,
        asset: 'USD',
        amountMinor: 100n,
        feeBackMinor: 1n,
        split: { reserveMinor: 10n, pendingMinor: 80n, settledMinor: 0n },
        to: { kind: 'wallet', userId: C },
      }),
    ).toThrow(/must equal/);
  });

  it('refuses recovery larger than the settlement', () => {
    expect(() =>
      merchantTemplates.settle({ settlementId: 's', merchantId: M, asset: 'USD', amountMinor: 10n, recoverLossesMinor: 11n }),
    ).toThrow(/exceeds/);
  });

  it('refuses a merchant id that would shift the account segments', () => {
    expect(() => coa.merchant('a:b', 'USD', 'SETTLED')).toThrow(/invalid merchant id/);
  });
});

describe('parsing merchant account codes', () => {
  it('accepts all four merchant sub-accounts', () => {
    for (const sub of ['PENDING_SETTLEMENT', 'SETTLED', 'RESERVE', 'DISPUTED'] as const) {
      const ref = parseAccountCode(`LIABILITY:MERCHANT:${M}:USD:${sub}`);
      expect(ref.ownerRef).toBe(M);
      expect(ref.asset).toBe('USD');
    }
  });

  it('refuses a typo, a missing segment, an extra one, and a non-liability', () => {
    expect(() => parseAccountCode(`LIABILITY:MERCHANT:${M}:USD:SETTLE`)).toThrow(/unknown merchant sub-account/);
    expect(() => parseAccountCode(`LIABILITY:MERCHANT:${M}:USD`)).toThrow();
    expect(() => parseAccountCode(`LIABILITY:MERCHANT:${M}:USD:SETTLED:extra`)).toThrow();
    expect(() => parseAccountCode(`ASSET:MERCHANT:${M}:USD:SETTLED`)).toThrow(/liabilities/);
  });

  it('accepts the losses accounts through the SYSTEM grammar', () => {
    expect(parseAccountCode('EXPENSE:SYSTEM:LOSSES:DISPUTES:USD').asset).toBe('USD');
  });
});
