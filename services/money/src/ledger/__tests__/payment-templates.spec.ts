import { describe, expect, it } from 'vitest';
import { paymentIdem, paymentTemplates } from '../payment-templates.js';
import { templates } from '../templates.js';
import type { PostEntryInput } from '../ledger.service.js';

/**
 * Posting schemes S6–S9 (M03). Mirrors `docs/posting-schemes.md` §3b.
 *
 * The ledger re-validates everything on write, so these tests exist to catch a
 * wrong *template* before it ever reaches the ledger — and to pin the two
 * decisions that are easy to get subtly wrong: reserving the gross, and not
 * charging a fee on a returned transfer.
 */

/** Signed sum per asset; must be exactly zero for a balanced entry (I1). */
function drift(entry: PostEntryInput): Map<string, bigint> {
  const byAsset = new Map<string, bigint>();
  for (const p of entry.postings) {
    const sign = p.direction === 'DR' ? 1n : -1n;
    byAsset.set(p.account.asset, (byAsset.get(p.account.asset) ?? 0n) + sign * p.amountMinor);
  }
  return byAsset;
}

function expectBalanced(entry: PostEntryInput) {
  for (const [asset, delta] of drift(entry)) {
    expect(delta, `${entry.type} is unbalanced in ${asset}`).toBe(0n);
  }
  for (const p of entry.postings) {
    expect(p.amountMinor > 0n, `${entry.type} has a non-positive posting`).toBe(true);
  }
  expect(entry.postings.length).toBeGreaterThanOrEqual(2);
}

const U = 'u1';
const AMOUNT = 50_000n; // 500.00
const FEE = 450n; //   4.50
const GROSS = AMOUNT + FEE;

describe('S6 — bank transfer initiated', () => {
  const e = paymentTemplates.bankTransferInitiate(U, 'USD', AMOUNT, FEE, 't1');

  it('is balanced', () => expectBalanced(e));

  it('reserves amount PLUS fee, not just the amount', () => {
    // If only the amount were held, the user could spend the rest mid-flight
    // and leave nothing to charge the fee against at settlement.
    const held = e.postings.find((p) => p.account.code.endsWith(':HELD'))!;
    expect(held.amountMinor).toBe(GROSS);
    expect(held.direction).toBe('CR');
  });

  it('moves value only between the user\'s own sub-accounts', () => {
    // A hold must not change net worth — every posting belongs to this user.
    for (const p of e.postings) expect(p.account.code).toContain(`USER:${U}:`);
  });

  it('rejects a non-positive amount or negative fee', () => {
    expect(() => paymentTemplates.bankTransferInitiate(U, 'USD', 0n, FEE, 't')).toThrow(/positive/i);
    expect(() => paymentTemplates.bankTransferInitiate(U, 'USD', AMOUNT, -1n, 't')).toThrow(/negative/i);
  });
});

describe('S7 — bank transfer settled', () => {
  const e = paymentTemplates.bankTransferSettle(U, 'USD', AMOUNT, FEE, 't1', 'wire');

  it('is balanced', () => expectBalanced(e));

  it('releases the whole held gross', () => {
    const held = e.postings.find((p) => p.account.code.endsWith(':HELD'))!;
    expect(held.direction).toBe('DR');
    expect(held.amountMinor).toBe(GROSS);
  });

  it('sends the amount to settlement and recognises the fee as income', () => {
    const settle = e.postings.find((p) => p.account.code.includes(':SETTLEMENT:'))!;
    const fee = e.postings.find((p) => p.account.code.includes(':FEES:'))!;
    expect(settle.amountMinor).toBe(AMOUNT);
    expect(fee.amountMinor).toBe(FEE);
  });

  it('routes instant and wire to different settlement accounts', () => {
    const wire = paymentTemplates.bankTransferSettle(U, 'USD', AMOUNT, FEE, 't', 'wire');
    const instant = paymentTemplates.bankTransferSettle(U, 'USD', AMOUNT, FEE, 't', 'instant');
    expect(wire.postings.some((p) => p.account.code.includes('SETTLEMENT:WIRE'))).toBe(true);
    expect(instant.postings.some((p) => p.account.code.includes('SETTLEMENT:INSTANT'))).toBe(true);
  });

  it('omits the fee posting entirely when the fee is zero', () => {
    // A zero-amount posting would violate I2, so it must be absent, not zero.
    const free = paymentTemplates.bankTransferSettle(U, 'USD', AMOUNT, 0n, 't', 'wire');
    expect(free.postings.some((p) => p.account.code.includes(':FEES:'))).toBe(false);
    expectBalanced(free);
  });
});

describe('S8 — bank transfer returned', () => {
  const e = paymentTemplates.bankTransferReturn(U, 'USD', AMOUNT, FEE, 't1');

  it('is balanced', () => expectBalanced(e));

  it('refunds the FULL gross including the fee', () => {
    // A transfer that never arrived must not cost the user anything.
    const back = e.postings.find((p) => p.account.code.endsWith(':AVAILABLE'))!;
    expect(back.direction).toBe('CR');
    expect(back.amountMinor).toBe(GROSS);
  });

  it('never touches a fee income account', () => {
    expect(e.postings.some((p) => p.account.code.includes(':FEES:'))).toBe(false);
  });
});

describe('S9 — link paid by a guest', () => {
  const e = paymentTemplates.linkPaidByGuest('payee', 'USD', 1_250n, 25n, 'l1', 'p1');

  it('is balanced', () => expectBalanced(e));

  it('credits the payee net of fee and books the fee', () => {
    const payee = e.postings.find((p) => p.account.code.includes('USER:payee'))!;
    const fee = e.postings.find((p) => p.account.code.includes(':FEES:LINK'))!;
    expect(payee.amountMinor).toBe(1_225n);
    expect(fee.amountMinor).toBe(25n);
  });

  it('sources the funds from guest clearing, since a guest has no wallet', () => {
    const src = e.postings.find((p) => p.direction === 'DR')!;
    expect(src.account.code).toContain('CLEARING:GUEST');
  });

  it('refuses a fee that would consume the whole payment (I2)', () => {
    expect(() => paymentTemplates.linkPaidByGuest('p', 'USD', 100n, 100n, 'l', 'x')).toThrow(/less than/i);
  });
});

describe('full wire lifecycle', () => {
  it('initiate + settle leaves the user down exactly the gross', () => {
    const init = paymentTemplates.bankTransferInitiate(U, 'USD', AMOUNT, FEE, 't1');
    const settle = paymentTemplates.bankTransferSettle(U, 'USD', AMOUNT, FEE, 't1', 'wire');

    // Net effect on the user's AVAILABLE across both entries.
    const availableDelta = [...init.postings, ...settle.postings]
      .filter((p) => p.account.code === `LIABILITY:USER:${U}:USD:AVAILABLE`)
      .reduce((acc, p) => acc + (p.direction === 'CR' ? 1n : -1n) * p.amountMinor, 0n);
    expect(availableDelta).toBe(-GROSS);

    // And HELD returns to zero — nothing is stranded.
    const heldDelta = [...init.postings, ...settle.postings]
      .filter((p) => p.account.code === `LIABILITY:USER:${U}:USD:HELD`)
      .reduce((acc, p) => acc + (p.direction === 'CR' ? 1n : -1n) * p.amountMinor, 0n);
    expect(heldDelta).toBe(0n);
  });

  it('initiate + return leaves the user exactly where they started', () => {
    const init = paymentTemplates.bankTransferInitiate(U, 'USD', AMOUNT, FEE, 't2');
    const ret = paymentTemplates.bankTransferReturn(U, 'USD', AMOUNT, FEE, 't2');

    for (const sub of ['AVAILABLE', 'HELD']) {
      const delta = [...init.postings, ...ret.postings]
        .filter((p) => p.account.code === `LIABILITY:USER:${U}:USD:${sub}`)
        .reduce((acc, p) => acc + (p.direction === 'CR' ? 1n : -1n) * p.amountMinor, 0n);
      expect(delta, `${sub} should be unchanged after a returned transfer`).toBe(0n);
    }
  });
});

describe('idempotency keys', () => {
  it('are distinct per stage so one transfer cannot collide with itself', () => {
    const keys = new Set([
      paymentIdem.transferInit('t1'),
      paymentIdem.transferSettle('t1'),
      paymentIdem.transferReturn('t1'),
    ]);
    expect(keys.size).toBe(3);
  });

  it('are stable across calls — a retry reuses the same key', () => {
    expect(paymentIdem.transferSettle('t1')).toBe(paymentIdem.transferSettle('t1'));
    expect(paymentIdem.linkPay('l1', 'p1')).toBe(paymentIdem.linkPay('l1', 'p1'));
  });

  it('differ per transfer', () => {
    expect(paymentIdem.transferInit('t1')).not.toBe(paymentIdem.transferInit('t2'));
  });
});

describe('property: every payments template balances for random amounts', () => {
  it('holds across 500 randomized cases', () => {
    const rnd = (max: bigint) => BigInt(1 + Math.floor(Math.random() * Number(max)));
    for (let i = 0; i < 500; i++) {
      const amount = rnd(10_000_000n);
      const fee = BigInt(Math.floor(Math.random() * Number(amount / 2n)));

      expectBalanced(paymentTemplates.bankTransferInitiate(U, 'USD', amount, fee, `t${i}`));
      expectBalanced(paymentTemplates.bankTransferSettle(U, 'USD', amount, fee, `t${i}`, 'wire'));
      expectBalanced(paymentTemplates.bankTransferReturn(U, 'USD', amount, fee, `t${i}`));
      if (fee < amount) {
        expectBalanced(paymentTemplates.linkPaidByGuest('p', 'USD', amount, fee, 'l', `p${i}`));
      }
      // P2P (S2) is reused unchanged by M03, so it is exercised here too.
      if (fee < amount) {
        expectBalanced(templates.p2pTransfer('a', 'b', 'USD', amount, fee, `p2p${i}`));
      }
    }
  });
});
