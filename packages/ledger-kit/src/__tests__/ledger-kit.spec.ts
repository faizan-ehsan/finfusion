import { describe, expect, it } from 'vitest';
import {
  assertBalanced,
  cardIdem,
  cardTemplates,
  coa,
  merchantIdem,
  merchantTemplates,
  mulRate,
  parseAccountCode,
  paymentIdem,
  paymentTemplates,
  templates,
  toMajor,
  toMinor,
  toWireEntry,
  type LedgerEntryInput,
} from '../index.js';

/**
 * This package decides how money is *named* and *shaped* for every service that
 * moves it. Nothing here talks to a database, which is exactly why it is worth
 * testing hard: a wrong account string or a lost digit is silent, and by the
 * time a balance looks wrong the entry is already written.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const MERCHANT = '33333333-3333-4333-8333-333333333333';

// --- Money math --------------------------------------------------------------

describe('toMinor', () => {
  it('converts without going through a float', () => {
    expect(toMinor('12.34', 2)).toBe(1234n);
    expect(toMinor('0.01', 2)).toBe(1n);
    expect(toMinor('1000', 2)).toBe(100_000n);
  });

  it('pads a short fraction to the asset scale', () => {
    expect(toMinor('1.5', 2)).toBe(150n);
    expect(toMinor('1.5', 8)).toBe(150_000_000n);
  });

  it('handles a zero-scale currency', () => {
    // JPY has no minor unit at all — 100 yen is 100, not 10000.
    expect(toMinor('100', 0)).toBe(100n);
  });

  it('handles eight decimal places without losing the tail', () => {
    // 0.1 + 0.2 !== 0.3 in binary floating point; this is why amounts are
    // strings all the way down.
    expect(toMinor('0.00000001', 8)).toBe(1n);
    expect(toMinor('21000000.12345678', 8)).toBe(2_100_000_012_345_678n);
  });

  it('stays exact well past 2^53', () => {
    const exact = toMinor('99999999999999999.99', 2);
    expect(exact.toString()).toBe('9999999999999999999');
    // And the same value once a float has touched it. Written as a round-trip
    // rather than against a literal, because a numeric literal that large is
    // *already* rounded by the parser — the comparison would pass for the
    // wrong reason.
    expect(BigInt(Number(exact))).not.toBe(exact);
    expect(BigInt(Number(exact)).toString()).toBe('10000000000000000000');
  });

  it('refuses more precision than the asset has', () => {
    // Better to reject than to round silently: the user typed a number, and
    // quietly dropping part of it is how a fraction of a cent goes missing.
    expect(() => toMinor('1.234', 2)).toThrow(/decimal places/i);
    expect(() => toMinor('1.1', 0)).toThrow(/decimal places/i);
  });

  it('refuses anything that is not a plain decimal', () => {
    for (const bad of ['', ' ', 'abc', '1e5', '-1.00', '1,000.00', '1.2.3', 'NaN', 'Infinity']) {
      expect(() => toMinor(bad, 2), bad).toThrow(/Invalid decimal/i);
    }
  });
});

describe('toMajor', () => {
  it('is the inverse of toMinor', () => {
    for (const [major, scale] of [
      ['12.34', 2],
      ['0.01', 2],
      ['100', 0],
      ['0.00000001', 8],
      ['21000000.12345678', 8],
    ] as Array<[string, number]>) {
      expect(toMajor(toMinor(major, scale), scale)).toBe(
        scale === 0 ? major : major.includes('.') ? major : `${major}.${'0'.repeat(scale)}`,
      );
    }
  });

  it('pads a small amount rather than dropping the leading zero', () => {
    expect(toMajor(1n, 2)).toBe('0.01');
    expect(toMajor(1n, 8)).toBe('0.00000001');
    expect(toMajor(0n, 2)).toBe('0.00');
  });

  it('keeps the sign on a negative balance', () => {
    // System accounts are allowed to go negative; a formatter that dropped the
    // minus would turn a liability into an asset on screen.
    expect(toMajor(-1234n, 2)).toBe('-12.34');
    expect(toMajor(-1n, 2)).toBe('-0.01');
  });
});

describe('mulRate', () => {
  it('applies a rate across scales', () => {
    // 100.00 USD at 278.50 → 27850.00 PKR
    expect(mulRate(10_000n, 2, '278.50', 2)).toBe(2_785_000n);
  });

  it('crosses between a 2-scale and an 8-scale asset', () => {
    // 100.00 USD at 0.00001 BTC per USD → 0.00100000 BTC
    expect(mulRate(10_000n, 2, '0.00001', 8)).toBe(100_000n);
  });

  it('floors rather than rounding', () => {
    // 0.05 at 0.333 = 0.01665 → 0.01. Rounding up would create a cent that no
    // one paid for, and across an entry that cent has to come from somewhere.
    expect(mulRate(5n, 2, '0.333', 2)).toBe(1n);
    expect(mulRate(1n, 2, '0.999', 2)).toBe(0n);
  });

  it('is exact on amounts a float would round', () => {
    const result = mulRate(9_007_199_254_740_993n, 2, '1.00', 2);
    expect(result).toBe(9_007_199_254_740_993n);
  });
});

// --- Account codes -----------------------------------------------------------

describe('Account codes', () => {
  it('builds the documented shapes', () => {
    expect(coa.user(USER, 'USD').code).toBe(`LIABILITY:USER:${USER}:USD:AVAILABLE`);
    expect(coa.user(USER, 'USD', 'HELD').code).toBe(`LIABILITY:USER:${USER}:USD:HELD`);
    expect(coa.demoTreasury('USD').code).toBe('EQUITY:SYSTEM:DEMO_TREASURY:USD');
    expect(coa.fees('P2P', 'USD').code).toBe('INCOME:SYSTEM:FEES:P2P:USD');
    expect(coa.clearing('FX', 'USD').code).toBe('ASSET:SYSTEM:CLEARING:FX:USD');
    expect(coa.settlement('WIRE', 'USD').code).toBe('ASSET:SYSTEM:SETTLEMENT:WIRE:USD');
  });

  it('round-trips every builder through the parser', () => {
    // The parser is what the internal posting endpoint uses on a caller-supplied
    // string. If it and the builders ever disagreed, one service would post to
    // an account another cannot read.
    const built = [
      coa.user(USER, 'USD'),
      coa.user(USER, 'JPY', 'HELD'),
      coa.user(USER, 'BTC', 'PENDING'),
      coa.demoTreasury('EUR'),
      coa.fees('LINK', 'PKR'),
      coa.clearing('GUEST', 'USD'),
      coa.settlement('INSTANT', 'USD'),
      // M04 additions. The savings account is the one that mattered: it is six
      // segments, and the parser rejected every six-segment code until it was
      // taught this shape — so S12 would have generated an account the posting
      // endpoint refused, and nothing would have caught it until a service
      // tried to save money into a pocket.
      coa.savingsPocket(USER, 'USD', 'pocket-1'),
      coa.vouchersOutstanding('USD'),
      coa.profitPaid('USD'),
      coa.remitPayable('PKR'),
    ];
    for (const ref of built) {
      const parsed = parseAccountCode(ref.code);
      expect(parsed, ref.code).toEqual(ref);
    }
  });

  it('gives every pocket its own account and refuses an ambiguous id', () => {
    expect(coa.savingsPocket(USER, 'USD', 'a').code).not.toBe(
      coa.savingsPocket(USER, 'USD', 'b').code,
    );
    // `:` is the segment separator, so a pocket id containing one would shift
    // every later segment and re-point the posting at a different account.
    expect(() => coa.savingsPocket(USER, 'USD', 'a:b')).toThrow(/":"/);
    expect(() => coa.savingsPocket(USER, 'USD', '')).toThrow(/pocket id/i);
  });

  it('keeps CLEARING and SETTLEMENT distinct', () => {
    // Clearing nets to zero inside one operation; settlement holds a real
    // external position until a counterparty confirms. Conflating them would
    // make reconciliation meaningless.
    expect(coa.clearing('WIRE', 'USD').code).not.toBe(coa.settlement('WIRE', 'USD').code);
  });

  it('throws on a shape it does not recognise instead of guessing', () => {
    // A mis-parsed asset silently breaks the per-asset balance invariant (I1),
    // so anything unfamiliar has to be an error rather than a best guess.
    for (const bad of [
      'LIABILITY:USER:x:USD', // missing sub-account
      `LIABILITY:USER:${USER}:USD:SAVINGS`, // unknown sub
      'LIABILITY:USER::USD:AVAILABLE', // missing id
      'WEALTH:SYSTEM:FEES:P2P:USD', // unknown type
      'INCOME:PARTNER:FEES:P2P:USD', // unknown owner
      'INCOME:SYSTEM:FEES:A:B:USD', // too many segments
      'LIABILITY:USD', // too few
      '',
      // Teaching the parser the savings shape must not have relaxed the length
      // check for everything else: a typo after a normal sub-account would post
      // to an account nobody reconciles.
      `LIABILITY:USER:${USER}:USD:AVAILABLE:oops`,
      `LIABILITY:USER:${USER}:USD:SAVINGS:`, // missing pocket id
      `LIABILITY:USER:${USER}:USD:SAVINGS:a:b`, // too many segments
    ]) {
      expect(() => parseAccountCode(bad), bad).toThrow();
    }
  });
});

// --- Entries -----------------------------------------------------------------

describe('toWireEntry', () => {
  it('serialises amounts as strings, never numbers', () => {
    const entry = templates.demoFunding(USER, 'BTC', 2_100_000_012_345_678n, 'k');
    const wire = toWireEntry(entry);

    for (const p of wire.postings) {
      expect(typeof p.amountMinor).toBe('string');
    }
    // JSON.stringify throws outright on a BigInt, and coercing to Number would
    // quietly lose precision above 2^53 — reachable for JPY, routine for satoshi.
    const round = JSON.parse(JSON.stringify(wire)) as typeof wire;
    expect(round.postings[0]?.amountMinor).toBe('2100000012345678');
    expect(BigInt(round.postings[0]!.amountMinor)).toBe(2_100_000_012_345_678n);
  });

  it('leaves the idempotency key out of the body', () => {
    // It travels as the Idempotency-Key header, which is where the endpoint
    // reads it from; duplicating it invites the two copies to disagree.
    const wire = toWireEntry(templates.demoFunding(USER, 'USD', 100n, 'the-key'));
    expect(JSON.stringify(wire)).not.toContain('the-key');
  });

  it('omits metadata entirely when there is none', () => {
    const wire = toWireEntry({ type: 't', idempotencyKey: 'k', postings: [] });
    expect('metadata' in wire).toBe(false);
  });
});

describe('assertBalanced', () => {
  const leg = (asset: string, direction: 'DR' | 'CR', amountMinor: bigint) => ({
    account: coa.user(USER, asset),
    direction,
    amountMinor,
  });

  it('accepts an entry whose legs net to zero per asset', () => {
    expect(() =>
      assertBalanced({
        type: 't',
        idempotencyKey: 'k',
        postings: [leg('USD', 'DR', 100n), leg('USD', 'CR', 100n)],
      }),
    ).not.toThrow();
  });

  it('rejects legs that do not net to zero', () => {
    expect(() =>
      assertBalanced({
        type: 't',
        idempotencyKey: 'k',
        postings: [leg('USD', 'DR', 100n), leg('USD', 'CR', 99n)],
      }),
    ).toThrow(/do not balance/i);
  });

  it('balances per asset, not in total', () => {
    // Two currencies that happen to cancel numerically are still two unbalanced
    // entries. This is invariant I1, and it is the reason FX posts two entries.
    expect(() =>
      assertBalanced({
        type: 't',
        idempotencyKey: 'k',
        postings: [leg('USD', 'DR', 100n), leg('EUR', 'CR', 100n)],
      }),
    ).toThrow(/USD|EUR/);
  });

  it('rejects a zero or negative posting', () => {
    // Invariant I2. Direction carries the sign; an amount never does.
    expect(() =>
      assertBalanced({ type: 't', idempotencyKey: 'k', postings: [leg('USD', 'DR', 0n)] }),
    ).toThrow(/must be > 0/);
    expect(() =>
      assertBalanced({
        type: 't',
        idempotencyKey: 'k',
        postings: [leg('USD', 'DR', -5n), leg('USD', 'CR', -5n)],
      }),
    ).toThrow(/must be > 0/);
  });
});

// --- The posting schemes -----------------------------------------------------

/** Every scheme S1–S30 this package builds, with the arguments each needs. */
const everyScheme: Array<[string, () => LedgerEntryInput | LedgerEntryInput[]]> = [
  ['S1 demo funding', () => templates.demoFunding(USER, 'USD', 100_00n, 'i')],
  ['S2 p2p, no fee', () => templates.p2pTransfer(USER, OTHER, 'USD', 100_00n, 0n, 'i')],
  ['S2 p2p, with fee', () => templates.p2pTransfer(USER, OTHER, 'USD', 100_00n, 1_50n, 'i')],
  ['S3 fx convert', () => templates.fxConvert(USER, 'USD', 'PKR', 100_00n, 27_850_00n, 50_00n, 'i', 'q')],
  ['S4 fee', () => templates.fee(USER, 'P2P', 'USD', 1_00n, 'i')],
  ['S5a hold', () => templates.hold(USER, 'USD', 50_00n, 'i')],
  ['S5b release', () => templates.release(USER, 'USD', 50_00n, 'i')],
  ['S6 transfer initiate', () => paymentTemplates.bankTransferInitiate(USER, 'USD', 500_00n, 5_00n, 't')],
  ['S7 settle, wire', () => paymentTemplates.bankTransferSettle(USER, 'USD', 500_00n, 5_00n, 't', 'wire')],
  ['S7 settle, no fee', () => paymentTemplates.bankTransferSettle(USER, 'USD', 500_00n, 0n, 't', 'instant')],
  ['S8 transfer return', () => paymentTemplates.bankTransferReturn(USER, 'USD', 500_00n, 5_00n, 't')],
  ['S9 guest link pay', () => paymentTemplates.linkPaidByGuest(USER, 'USD', 25_00n, 1_00n, 'l', 'p')],
  ['S9 guest link, no fee', () => paymentTemplates.linkPaidByGuest(USER, 'USD', 25_00n, 0n, 'l', 'p')],
  ['S16 card authorize', () => cardTemplates.authorize(USER, 'USD', 42_50n, 'a')],
  ['S17 card capture, full', () => cardTemplates.capture(USER, 'USD', 42_50n, 'c', 'a')],
  ['S17 card capture, partial', () => cardTemplates.capture(USER, 'USD', 30_00n, 'c', 'a')],
  ['S18 card release', () => cardTemplates.release(USER, 'USD', 12_50n, 'a')],
  ['S19 card refund', () => cardTemplates.refund(USER, 'USD', 42_50n, 'r', 'c')],
  ['S20 card chargeback', () => cardTemplates.chargeback(USER, 'USD', 42_50n, 'cb', 'c')],
  // M06 — the worked numbers are reproduced leg by leg in merchant-templates.spec.ts.
  ['S21 merchant wallet payment', () => merchantTemplates.paymentFromWallet({ paymentId: 'p', merchantId: MERCHANT, customerId: USER, asset: 'USD', grossMinor: 100_00n, feeMinor: 1_50n, reserveMinor: 10_00n })],
  ['S22 merchant card payment', () => merchantTemplates.paymentByCard({ paymentId: 'p', merchantId: MERCHANT, captureId: 'c', asset: 'USD', grossMinor: 100_00n, feeMinor: 3_20n, reserveMinor: 10_00n })],
  ['S23 merchant settlement with recovery', () => merchantTemplates.settle({ settlementId: 's', merchantId: MERCHANT, asset: 'USD', amountMinor: 88_50n, recoverLossesMinor: 20_00n, recoverFeesMinor: 15_00n })],
  ['S24 merchant reserve release', () => merchantTemplates.releaseReserve({ paymentId: 'p', merchantId: MERCHANT, asset: 'USD', amountMinor: 10_00n })],
  ['S25 merchant refund to wallet', () => merchantTemplates.refund({ refundId: 'r', paymentId: 'p', merchantId: MERCHANT, asset: 'USD', amountMinor: 40_00n, feeBackMinor: 60n, split: { reserveMinor: 4_00n, pendingMinor: 35_40n, settledMinor: 0n }, to: { kind: 'wallet', userId: USER } })],
  ['S25 merchant refund to card', () => merchantTemplates.refund({ refundId: 'r', paymentId: 'p', merchantId: MERCHANT, asset: 'USD', amountMinor: 100_00n, feeBackMinor: 3_20n, split: { reserveMinor: 10_00n, pendingMinor: 0n, settledMinor: 86_80n }, to: { kind: 'card' } })],
  ['S26 merchant dispute freeze', () => merchantTemplates.disputeFreeze({ disputeId: 'd', merchantId: MERCHANT, asset: 'USD', split: { reserveMinor: 10_00n, pendingMinor: 0n, settledMinor: 88_50n } })],
  ['S27 merchant dispute release', () => merchantTemplates.disputeRelease({ disputeId: 'd', merchantId: MERCHANT, asset: 'USD', split: { reserveMinor: 10_00n, pendingMinor: 0n, settledMinor: 88_50n } })],
  ['S28 merchant dispute loss with shortfall', () => merchantTemplates.disputeLoss({ disputeId: 'd', merchantId: MERCHANT, asset: 'USD', frozenMinor: 78_50n, feeBackMinor: 1_50n, shortfallMinor: 20_00n, to: { kind: 'wallet', userId: USER } })],
  ['S28 merchant dispute fee', () => merchantTemplates.disputeFee({ disputeId: 'd', merchantId: MERCHANT, asset: 'USD', amountMinor: 15_00n })],
  ['S29 merchant withdrawal', () => merchantTemplates.withdraw({ withdrawalId: 'w', merchantId: MERCHANT, ownerUserId: OTHER, asset: 'USD', amountMinor: 50_00n })],
  ['S30 card chargeback reversal', () => cardTemplates.chargebackReversal(USER, 'USD', 60_00n, 40_00n, 'cb')],
];

describe('Every posting scheme', () => {
  it.each(everyScheme)('%s balances per asset', (_name, build) => {
    // The single most valuable assertion in the package. A template that does
    // not balance is rejected by the ledger at write time — but by then the
    // caller has already decided money should move, and the failure surfaces as
    // a 400 from another service rather than at its source.
    const entries = build();
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      expect(() => assertBalanced(entry)).not.toThrow();
    }
  });

  it.each(everyScheme)('%s uses only parseable account codes', (_name, build) => {
    const entries = build();
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      for (const p of entry.postings) {
        expect(() => parseAccountCode(p.account.code), p.account.code).not.toThrow();
        expect(parseAccountCode(p.account.code).asset).toBe(p.account.asset);
      }
    }
  });
});

describe('Scheme specifics', () => {
  it('S2 credits the recipient net of the fee, and routes the fee to income', () => {
    const entry = templates.p2pTransfer(USER, OTHER, 'USD', 100_00n, 1_50n, 'i');
    const debit = entry.postings.find((p) => p.direction === 'DR');
    const credit = entry.postings.find(
      (p) => p.direction === 'CR' && p.account.code.includes(OTHER),
    );
    const fee = entry.postings.find((p) => p.account.code.startsWith('INCOME'));

    expect(debit?.amountMinor).toBe(100_00n); // sender pays the gross
    expect(credit?.amountMinor).toBe(98_50n); // recipient gets the net
    expect(fee?.amountMinor).toBe(1_50n);
  });

  it('S2 omits the fee leg entirely when the fee is zero', () => {
    // A zero-amount posting would violate I2, so the leg has to disappear
    // rather than be written as 0.
    const entry = templates.p2pTransfer(USER, OTHER, 'USD', 100_00n, 0n, 'i');
    expect(entry.postings).toHaveLength(2);
    expect(entry.postings.some((p) => p.account.code.startsWith('INCOME'))).toBe(false);
  });

  it('refuses a fee that would swallow the whole amount', () => {
    // Invariant I2 again, caught at the template rather than at the ledger.
    expect(() => templates.p2pTransfer(USER, OTHER, 'USD', 100n, 100n, 'i')).toThrow(/fee/i);
    expect(() => templates.p2pTransfer(USER, OTHER, 'USD', 100n, 101n, 'i')).toThrow(/fee/i);
    expect(() => paymentTemplates.linkPaidByGuest(USER, 'USD', 100n, 100n, 'l', 'p')).toThrow(/fee/i);
    expect(() =>
      templates.fxConvert(USER, 'USD', 'PKR', 100n, 100n, 100n, 'i', 'q'),
    ).toThrow(/fee/i);
  });

  it('S3 posts two entries, one per asset, with distinct keys', () => {
    // One entry spanning two currencies could never balance per asset, so a
    // convert is two entries sharing a quote — and two entries sharing an
    // idempotency key would collapse into one on replay.
    const [out, into] = templates.fxConvert(USER, 'USD', 'PKR', 100_00n, 27_850_00n, 50_00n, 'i', 'q');
    expect(out.idempotencyKey).not.toBe(into.idempotencyKey);
    expect(new Set(out.postings.map((p) => p.account.asset))).toEqual(new Set(['USD']));
    expect(new Set(into.postings.map((p) => p.account.asset))).toEqual(new Set(['PKR']));
  });

  it('S6 reserves the fee alongside the amount', () => {
    // Reserving only the amount would let the user spend the remainder while a
    // wire is in flight, leaving nothing to charge the fee against at settlement.
    const entry = paymentTemplates.bankTransferInitiate(USER, 'USD', 500_00n, 5_00n, 't');
    expect(entry.postings.every((p) => p.amountMinor === 505_00n)).toBe(true);
  });

  it('S7 recognises the fee as income only at settlement', () => {
    const settle = paymentTemplates.bankTransferSettle(USER, 'USD', 500_00n, 5_00n, 't', 'wire');
    const fee = settle.postings.find((p) => p.account.code.startsWith('INCOME'));
    expect(fee?.amountMinor).toBe(5_00n);

    const initiate = paymentTemplates.bankTransferInitiate(USER, 'USD', 500_00n, 5_00n, 't');
    expect(initiate.postings.some((p) => p.account.code.startsWith('INCOME'))).toBe(false);
  });

  it('S8 returns the whole gross, fee included', () => {
    // A transfer that never arrived must not cost anything.
    const ret = paymentTemplates.bankTransferReturn(USER, 'USD', 500_00n, 5_00n, 't');
    expect(ret.postings.every((p) => p.amountMinor === 505_00n)).toBe(true);
    expect(ret.postings.some((p) => p.account.code.startsWith('INCOME'))).toBe(false);
  });

  // --- M05 cards -------------------------------------------------------------

  it('S16 holds without changing net worth', () => {
    // Both legs are the user's own sub-accounts, so the global invariant is
    // untouched for the whole life of the authorization.
    const auth = cardTemplates.authorize(USER, 'USD', 42_50n, 'a');
    expect(auth.postings).toHaveLength(2);
    expect(auth.postings.every((p) => p.account.code.startsWith(`LIABILITY:USER:${USER}`))).toBe(true);
    expect(auth.postings.find((p) => p.direction === 'DR')!.account.code).toContain(':AVAILABLE');
    expect(auth.postings.find((p) => p.direction === 'CR')!.account.code).toContain(':HELD');
  });

  it('S17 captures only the slice asked for, leaving the rest held', () => {
    // The property that makes a split shipment possible. If capture ever
    // released the remainder, the second capture would have nothing to draw on.
    const capture = cardTemplates.capture(USER, 'USD', 30_00n, 'c', 'a');
    expect(capture.postings.every((p) => p.amountMinor === 30_00n)).toBe(true);
    expect(capture.postings.some((p) => p.account.code.includes(':AVAILABLE'))).toBe(false);
    expect(capture.postings.find((p) => p.direction === 'CR')!.account.code).toBe(
      'ASSET:SYSTEM:SETTLEMENT:CARD:USD',
    );
  });

  it('charges the cardholder no fee anywhere in the card lifecycle', () => {
    // §3e's central decision, asserted rather than left to the comments. A fee
    // leg appearing here would mean a cardholder being charged to spend, which
    // is not how cards work and would also break the refund reversal below.
    const everyCardScheme = [
      cardTemplates.authorize(USER, 'USD', 42_50n, 'a'),
      cardTemplates.capture(USER, 'USD', 42_50n, 'c', 'a'),
      cardTemplates.release(USER, 'USD', 42_50n, 'a'),
      cardTemplates.refund(USER, 'USD', 42_50n, 'r', 'c'),
      cardTemplates.chargeback(USER, 'USD', 42_50n, 'cb', 'c'),
    ];
    for (const entry of everyCardScheme) {
      expect(entry.postings.some((p) => p.account.code.startsWith('INCOME'))).toBe(false);
    }
  });

  it('S19 exactly reverses S17', () => {
    // A full refund must leave settlement and the user where they started —
    // which is only true because neither leg carries a fee.
    const capture = cardTemplates.capture(USER, 'USD', 42_50n, 'c', 'a');
    const refund = cardTemplates.refund(USER, 'USD', 42_50n, 'r', 'c');

    const settlementOf = (e: LedgerEntryInput) =>
      e.postings.find((p) => p.account.code.startsWith('ASSET:SYSTEM:SETTLEMENT'))!;

    expect(settlementOf(capture).direction).toBe('CR');
    expect(settlementOf(refund).direction).toBe('DR');
    expect(settlementOf(capture).amountMinor).toBe(settlementOf(refund).amountMinor);
  });

  it('S20 posts like a refund but is a different entry type', () => {
    // Same movement, different meaning — and the ledger records which, so M06
    // and M13 do not have to recover it from metadata later.
    const refund = cardTemplates.refund(USER, 'USD', 42_50n, 'r', 'c');
    const chargeback = cardTemplates.chargeback(USER, 'USD', 42_50n, 'cb', 'c');

    expect(refund.type).toBe('card_refund');
    expect(chargeback.type).toBe('card_chargeback');
    expect(chargeback.postings.map((p) => [p.account.code, p.direction, p.amountMinor])).toEqual(
      refund.postings.map((p) => [p.account.code, p.direction, p.amountMinor]),
    );
  });

  it('derives every card idempotency key from its own row', () => {
    // Re-running any stage must be a replay, never a second movement.
    expect(cardIdem.auth('a')).toBe('card-auth:a');
    expect(cardIdem.capture('c')).toBe('card-capture:c');
    expect(cardIdem.void('a')).toBe('card-void:a');
    expect(cardIdem.refund('r')).toBe('card-refund:r');
    expect(cardIdem.chargeback('cb')).toBe('card-chargeback:cb');

    // An authorization and its void share a row id and must not share a key.
    expect(cardIdem.auth('a')).not.toBe(cardIdem.void('a'));
  });

  it('refuses a non-positive amount on every card scheme', () => {
    expect(() => cardTemplates.authorize(USER, 'USD', 0n, 'a')).toThrow(/positive/);
    expect(() => cardTemplates.capture(USER, 'USD', -1n, 'c', 'a')).toThrow(/positive/);
    expect(() => cardTemplates.release(USER, 'USD', 0n, 'a')).toThrow(/positive/);
    expect(() => cardTemplates.refund(USER, 'USD', 0n, 'r', 'c')).toThrow(/positive/);
    expect(() => cardTemplates.chargeback(USER, 'USD', 0n, 'cb', 'c')).toThrow(/positive/);
  });

  it('S9 sources guest funds from a clearing account, not from thin air', () => {
    const entry = paymentTemplates.linkPaidByGuest(USER, 'USD', 25_00n, 1_00n, 'l', 'p');
    const source = entry.postings.find((p) => p.direction === 'DR');
    // A guest has no wallet to debit, so the value has to enter somewhere that
    // is visible and reconcilable rather than being conjured.
    expect(source?.account.code).toBe('ASSET:SYSTEM:CLEARING:GUEST:USD');
  });

  it('rejects a negative fee on every bank template', () => {
    // A negative fee is a credit to the user dressed as a charge.
    expect(() => paymentTemplates.bankTransferInitiate(USER, 'USD', 100n, -1n, 't')).toThrow(/fee/i);
    expect(() => paymentTemplates.bankTransferSettle(USER, 'USD', 100n, -1n, 't', 'wire')).toThrow(/fee/i);
    expect(() => paymentTemplates.bankTransferReturn(USER, 'USD', 100n, -1n, 't')).toThrow(/fee/i);
  });

  it('rejects a non-positive amount on every bank template', () => {
    for (const amount of [0n, -1n]) {
      expect(() => paymentTemplates.bankTransferInitiate(USER, 'USD', amount, 0n, 't')).toThrow();
      expect(() => paymentTemplates.bankTransferSettle(USER, 'USD', amount, 0n, 't', 'wire')).toThrow();
      expect(() => paymentTemplates.bankTransferReturn(USER, 'USD', amount, 0n, 't')).toThrow();
    }
  });
});

describe('Idempotency keys', () => {
  it('separate the stages of one transfer', () => {
    // Same transfer, three postings across its lifetime. Sharing a key would
    // make the settle silently replay the initiate.
    const keys = [
      paymentIdem.transferInit('t1'),
      paymentIdem.transferSettle('t1'),
      paymentIdem.transferReturn('t1'),
    ];
    expect(new Set(keys).size).toBe(3);
  });

  it('separate different transfers at the same stage', () => {
    expect(paymentIdem.transferInit('t1')).not.toBe(paymentIdem.transferInit('t2'));
  });

  it('are stable for the same inputs', () => {
    // A key that varied per call would defeat the entire mechanism: a retry
    // would post a second entry rather than replay the first.
    expect(paymentIdem.transferInit('t1')).toBe(paymentIdem.transferInit('t1'));
    expect(paymentIdem.linkPay('l', 'p')).toBe(paymentIdem.linkPay('l', 'p'));
  });

  it('key a link payment by both link and payment', () => {
    // A reusable link is paid many times; keying by link alone would let the
    // second payer replay the first payment and receive nothing.
    expect(paymentIdem.linkPay('l', 'p1')).not.toBe(paymentIdem.linkPay('l', 'p2'));
  });

  it('separate every stage of a merchant payment and a dispute', () => {
    // One payment, one dispute: nine postings over their lifetime. Any two
    // sharing a key would let the later silently replay the earlier — a
    // dispute fee replaying the loss would repay the customer and never charge.
    const keys = [
      merchantIdem.payment('x'),
      merchantIdem.settle('x'),
      merchantIdem.reserveRelease('x'),
      merchantIdem.refund('x'),
      merchantIdem.disputeFreeze('x'),
      merchantIdem.disputeRelease('x'),
      merchantIdem.disputeLoss('x'),
      merchantIdem.disputeFee('x'),
      merchantIdem.withdraw('x'),
      cardIdem.chargebackReversal('x'),
      cardIdem.chargeback('x'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
