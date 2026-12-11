import { describe, expect, it } from 'vitest';
import { newIdempotencyKey, railFits, type BankQuoteOption } from '../payments';

/**
 * These test the two places in the payments client where a wrong answer moves
 * money or blocks it: whether a rail can carry an amount, and whether two
 * requests count as the same attempt.
 *
 * Neither needs a DOM, which is the point. P3.9 shipped eleven wrong field
 * names into this app and every one of them was a plain-data mistake.
 */
const rail = (over: Partial<BankQuoteOption> = {}): BankQuoteOption =>
  ({
    rail: 'wire',
    label: 'Standard',
    description: 'Next business day',
    fee: '0',
    total: '100.00',
    etaSeconds: 86400,
    maxUsd: '25000',
    ...over,
  }) as BankQuoteOption;

describe('railFits', () => {
  it('accepts an amount under the ceiling', () => {
    expect(railFits(rail(), '100.00')).toBe(true);
  });

  it('accepts an amount exactly at the ceiling', () => {
    // The boundary is the whole question. A rail advertised as "up to 25,000"
    // that refuses 25,000 is wrong, and off-by-one here is invisible until a
    // user is refused a payment the UI told them was allowed.
    expect(railFits(rail(), '25000')).toBe(true);
  });

  it('refuses an amount over the ceiling', () => {
    expect(railFits(rail(), '25000.01')).toBe(false);
  });

  it('refuses rather than throws when the amount is not a number', () => {
    // An empty field is the normal state of a form before typing. Returning
    // false keeps the option visibly disabled; NaN comparisons would silently
    // return false anyway, but `Number.isFinite` says so on purpose.
    expect(railFits(rail(), '')).toBe(false);
    expect(railFits(rail(), 'abc')).toBe(false);
  });

  it('refuses when the server sends a ceiling it cannot parse', () => {
    // Fail closed. If the contract drifts, the safe direction is to disable the
    // rail, not to offer one the server will reject after the user commits.
    expect(railFits(rail({ maxUsd: 'unknown' }), '10')).toBe(false);
  });
});

describe('newIdempotencyKey', () => {
  it('carries the prefix so keys are attributable in the log', () => {
    expect(newIdempotencyKey('send')).toMatch(/^send-/);
  });

  it('does not repeat across attempts', () => {
    // A key that collides across two *different* attempts is the dangerous
    // direction: the second payment would be silently swallowed as a duplicate
    // and the user would be told it succeeded while no money moved. 500 draws
    // is enough to catch a same-millisecond collision, which is exactly the
    // case a naive `Date.now()`-only key would fail.
    const keys = new Set(Array.from({ length: 500 }, () => newIdempotencyKey('send')));
    expect(keys.size).toBe(500);
  });
});
