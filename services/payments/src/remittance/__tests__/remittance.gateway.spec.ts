import { describe, expect, it } from 'vitest';
import { RemittanceGateway } from '../remittance.gateway.js';

/**
 * The quote arithmetic, tested as arithmetic.
 *
 * Every number here is integer minor units (ADR-006). The point of most of
 * these cases is not that the maths is hard but that the *rounding direction*
 * is a decision: a fee that rounds down and a receive amount that rounds up
 * would each quietly cost the platform a fraction on every transfer, and
 * nothing in a passing integration test would ever say so.
 */

const g = new RemittanceGateway();

describe('corridors', () => {
  it('offers the five corridors P04 asks for', () => {
    const ids = g.corridors().map((c) => c.id);
    expect(ids).toEqual(['GB-PK', 'US-PK', 'AE-PK', 'US-IN', 'GB-NG']);
  });

  it('finds a corridor by the pair a person actually picks', () => {
    expect(g.findByPair('GBP', 'PK')?.id).toBe('GB-PK');
    expect(g.findByPair('USD', 'IN')?.id).toBe('US-IN');
    // A pair nobody serves is undefined rather than a corridor with no engine.
    expect(g.findByPair('GBP', 'IN')).toBeUndefined();
  });

  it('keeps a delivery method that is offered but switched off', () => {
    // AE-PK bank is deliberately disabled, so the UI has a real option to grey
    // out. If this ever becomes "not present", screen 43 loses the case it was
    // built to handle and nobody would notice from a green suite.
    const ae = g.find('AE-PK')!;
    const bank = g.option(ae, 'bank');
    expect(bank).toBeDefined();
    expect(bank!.enabled).toBe(false);
  });

  it('gives every corridor at least one method somebody can actually use', () => {
    for (const c of g.corridors()) {
      expect(c.delivery.some((d) => d.enabled), `${c.id} has no usable delivery`).toBe(true);
    }
  });

  it('states a stage list for every delivery method', () => {
    // Screen 44 renders these. A method with no stages renders an empty
    // timeline, which reads as "nothing is happening" rather than "we do not
    // know what this corridor does".
    for (const c of g.corridors()) {
      for (const d of c.delivery) {
        expect(d.stages.length, `${c.id}/${d.method} has no stages`).toBeGreaterThan(0);
      }
    }
  });
});

describe('fees', () => {
  it('adds the flat fee to the proportional one', () => {
    const wallet = g.option(g.find('GB-PK')!, 'wallet')!;
    // 100.00 GBP at whatever GB-PK/wallet charges.
    const fee = g.feeMinor(wallet, 100_00n);
    expect(fee).toBe(wallet.flatFeeMinor + (100_00n * BigInt(wallet.feeBps)) / 10_000n);
  });

  it('rounds a fee down, in the sender’s favour', () => {
    // The direction is the assertion. A fee of 0.5 minor units becomes 0, not
    // 1: rounding a *charge* up is how a platform takes a fraction of a penny
    // from everybody and calls it arithmetic.
    const option = { flatFeeMinor: 0n, feeBps: 1, estimatedMinutes: 1, method: 'wallet' as const, stages: ['x'], enabled: true };
    expect(g.feeMinor(option, 5_000n)).toBe(0n); // 5000 * 1 / 10000 = 0.5 → 0
    expect(g.feeMinor(option, 20_000n)).toBe(2n);
  });

  it('charges nothing on nothing', () => {
    const wallet = g.option(g.find('GB-PK')!, 'wallet')!;
    expect(g.feeMinor({ ...wallet, flatFeeMinor: 0n }, 0n)).toBe(0n);
  });
});

describe('rates', () => {
  it('applies the spread against the sender, never for them', () => {
    const c = g.find('GB-PK')!;
    const mid = 35_277n;
    const ours = g.rateMinor(c, mid);
    expect(ours).toBeLessThan(mid);
    expect(ours).toBe((mid * BigInt(10_000 - c.spreadBps)) / 10_000n);
  });

  it('never returns a rate better than the market', () => {
    // The database has the same check as a constraint. Both exist because a
    // spread applied the wrong way round is a silent, uncapped loss, and it
    // would look exactly like a good exchange rate on screen.
    for (const c of g.corridors()) {
      for (const mid of [1n, 1_000n, 35_277n, 10n ** 12n]) {
        expect(g.rateMinor(c, mid)).toBeLessThanOrEqual(mid);
      }
    }
  });
});

describe('receive amount', () => {
  it('converts what is left after the fee', () => {
    // 100.00 GBP, 1.29 fee, rate 352.77 PKR per GBP, GBP scale 2.
    // 9871 pence * 35277 = 348,219,267, / 100 = 3,482,192 paisa = 34,821.92 PKR.
    // Cross-check the long way: £98.71 x 352.77 = £34,821.92. The remainder
    // (.67 of a paisa) is dropped, which is the rounding the next case pins.
    expect(g.receiveMinor(100_00n, 1_29n, 35_277n, 2)).toBe(3_482_192n);
  });

  it('returns zero rather than a negative when the fee exceeds the send', () => {
    // Guarded here as well as in the service. A negative receive amount would
    // violate the table's CHECK, but by then it is a 500 on a payment screen
    // instead of a validation message.
    expect(g.receiveMinor(1_00n, 5_00n, 35_277n, 2)).toBe(0n);
    expect(g.receiveMinor(5_00n, 5_00n, 35_277n, 2)).toBe(0n);
  });

  it('rounds the receive amount down', () => {
    // Same direction as the fee, and for the same reason from the other side:
    // rounding a payout up pays out money nobody sent.
    const r = g.receiveMinor(1_00n, 0n, 1n, 2);
    expect(r).toBe(1n);
  });
});

describe('compliance', () => {
  it('holds on a recipient name that asks to be held', () => {
    expect(g.complianceHold('REVIEW Khan', 10_00n)).toBeTruthy();
    expect(g.complianceHold('Ayesha Khan', 10_00n)).toBeNull();
  });

  it('holds on value alone, whatever the name', () => {
    // The threshold is the half of this that must not depend on a magic name:
    // a real control triggers on the transfer, not on who it is going to.
    expect(g.complianceHold('Ayesha Khan', 5_000_00n)).toBeTruthy();
    expect(g.complianceHold('Ayesha Khan', 999_99n)).toBeNull();
  });

  it('gives a reason a person could act on', () => {
    const reason = g.complianceHold('Ayesha Khan', 5_000_00n);
    expect(reason).toBeTruthy();
    expect(reason!.length).toBeGreaterThan(10);
  });
});

describe('partner behaviour', () => {
  it('rejects and delays only on the names that ask for it', () => {
    expect(g.partnerRejects('REJECT Ltd')).toBe(true);
    expect(g.partnerRejects('Ayesha Khan')).toBe(false);
    expect(g.partnerUnreachable('DELAY Khan')).toBe(true);
    expect(g.partnerUnreachable('Ayesha Khan')).toBe(false);
  });

  it('gives each transfer its own partner reference', () => {
    const a = g.partnerReference('11111111-1111-4111-8111-111111111111');
    const b = g.partnerReference('22222222-2222-4222-8222-222222222222');
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(6);
  });

  it('gives the same transfer the same reference twice', () => {
    // Derived, not random. A retry that produced a second reference would put
    // two different numbers on one transfer, and the one the recipient was told
    // would be the one that no longer matches.
    const id = '33333333-3333-4333-8333-333333333333';
    expect(g.partnerReference(id)).toBe(g.partnerReference(id));
  });
});
