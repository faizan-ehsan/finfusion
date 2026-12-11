import { describe, expect, it } from 'vitest';
import { splitAmounts } from '../split.js';

const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

/**
 * M03 §10 names "split math" as a unit-test target, and it is the right choice:
 * every bug in this file is money that quietly does not add up.
 */
describe('Even split', () => {
  it('divides cleanly when it divides cleanly', () => {
    expect(splitAmounts({ totalMinor: 90_00n, method: 'even', participants: [{}, {}, {}] })).toEqual(
      [30_00n, 30_00n, 30_00n],
    );
  });

  it('places every leftover minor unit — the classic $10 three ways', () => {
    const shares = splitAmounts({
      totalMinor: 10_00n,
      method: 'even',
      participants: [{}, {}, {}],
    });
    // 333 + 333 + 334 in some order — never 333 × 3, which loses a cent.
    expect(sum(shares)).toBe(10_00n);
    expect(shares).toEqual([334n, 333n, 333n]);
  });

  it('keeps every share within one minor unit of every other', () => {
    // The alternative — dumping the whole remainder on one person — would put
    // them up to n-1 units out, which on a big table is visible unfairness.
    for (const [total, n] of [
      [100_00n, 7],
      [1n * 10n ** 8n + 7n, 9],
      [999_99n, 11],
    ] as const) {
      const shares = splitAmounts({
        totalMinor: total,
        method: 'even',
        participants: Array.from({ length: n }, () => ({})),
      });
      expect(sum(shares)).toBe(total);
      expect(Math.max(...shares.map(Number)) - Math.min(...shares.map(Number))).toBeLessThanOrEqual(
        1,
      );
    }
  });

  it('sums exactly for every total from 1 to 500, split 1..8 ways', () => {
    // Exhaustive rather than sampled: the whole property is "never off by one",
    // and off-by-one bugs hide in exactly the cases a hand-picked example misses.
    for (let n = 1; n <= 8; n++) {
      for (let total = n; total <= 500; total++) {
        const shares = splitAmounts({
          totalMinor: BigInt(total),
          method: 'even',
          participants: Array.from({ length: n }, () => ({})),
        });
        expect(sum(shares), `${total} / ${n}`).toBe(BigInt(total));
        expect(shares.every((s) => s > 0n), `${total} / ${n}`).toBe(true);
      }
    }
  });

  it('works at crypto scale without losing a satoshi', () => {
    const total = 123_456_789n; // 1.23456789 BTC
    const shares = splitAmounts({
      totalMinor: total,
      method: 'even',
      participants: Array.from({ length: 7 }, () => ({})),
    });
    expect(sum(shares)).toBe(total);
  });

  it('refuses a split where someone would owe nothing', () => {
    // 2 minor units among 3 people. Silently making someone's share zero would
    // be worse than refusing: they would show as a participant who owes 0.
    expect(() =>
      splitAmounts({ totalMinor: 2n, method: 'even', participants: [{}, {}, {}] }),
    ).toThrow(/round to zero/i);
  });

  it('refuses a zero or negative total', () => {
    expect(() => splitAmounts({ totalMinor: 0n, method: 'even', participants: [{}] })).toThrow(
      /greater than zero/i,
    );
    expect(() => splitAmounts({ totalMinor: -5n, method: 'even', participants: [{}] })).toThrow(
      /greater than zero/i,
    );
  });

  it('refuses a split with nobody in it', () => {
    expect(() => splitAmounts({ totalMinor: 100n, method: 'even', participants: [] })).toThrow(
      /at least one participant/i,
    );
  });
});

describe('Custom split', () => {
  it('accepts amounts that add up to the total', () => {
    expect(
      splitAmounts({
        totalMinor: 100_00n,
        method: 'custom',
        participants: [{ amountMinor: 60_00n }, { amountMinor: 40_00n }],
      }),
    ).toEqual([60_00n, 40_00n]);
  });

  it('refuses amounts that do not, and says so in the sender’s terms', () => {
    expect(() =>
      splitAmounts({
        totalMinor: 100_00n,
        method: 'custom',
        participants: [{ amountMinor: 60_00n }, { amountMinor: 39_99n }],
      }),
    ).toThrow(/add up to 9999 but the total is 10000/);
  });

  it('refuses a participant with no amount', () => {
    expect(() =>
      splitAmounts({
        totalMinor: 100n,
        method: 'custom',
        participants: [{ amountMinor: 100n }, {}],
      }),
    ).toThrow(/Participant 2 has no amount/);
  });
});

describe('Weighted split', () => {
  it('gives a double share to a participant weighted 2', () => {
    expect(
      splitAmounts({
        totalMinor: 120_00n,
        method: 'shares',
        participants: [{ shares: 1 }, { shares: 2 }, { shares: 1 }],
      }),
    ).toEqual([30_00n, 60_00n, 30_00n]);
  });

  it('places leftover units on whoever was rounded down hardest', () => {
    // 100 among weights 1:1:1 is 33.33 each with 1 unit spare; largest-remainder
    // gives it to the first, not to nobody.
    const shares = splitAmounts({
      totalMinor: 100n,
      method: 'shares',
      participants: [{ shares: 1 }, { shares: 1 }, { shares: 1 }],
    });
    expect(sum(shares)).toBe(100n);
    expect(shares).toEqual([34n, 33n, 33n]);
  });

  it('sums exactly across a spread of awkward weights', () => {
    const cases: Array<[bigint, number[]]> = [
      [100_00n, [1, 2, 3]],
      [77n, [5, 3, 2, 1]],
      [1_000_000n, [7, 11, 13]],
      [101n, [1, 1, 1, 1, 1, 1, 1]],
    ];
    for (const [total, weights] of cases) {
      const shares = splitAmounts({
        totalMinor: total,
        method: 'shares',
        participants: weights.map((w) => ({ shares: w })),
      });
      expect(sum(shares), `${total} / [${weights.join(',')}]`).toBe(total);
      expect(shares.every((s) => s > 0n)).toBe(true);
    }
  });

  it('is deterministic — the same input always produces the same split', () => {
    const run = () =>
      splitAmounts({
        totalMinor: 1_000n,
        method: 'shares',
        participants: [{ shares: 3 }, { shares: 3 }, { shares: 1 }],
      });
    expect(run()).toEqual(run());
  });

  it('refuses a weight that is not a positive whole number', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        splitAmounts({
          totalMinor: 100n,
          method: 'shares',
          participants: [{ shares: bad }, { shares: 1 }],
        }),
      ).toThrow(/positive whole number/i);
    }
  });

  it('refuses weights that would leave someone owing nothing', () => {
    expect(() =>
      splitAmounts({
        totalMinor: 10n,
        method: 'shares',
        participants: [{ shares: 1000 }, { shares: 1 }],
      }),
    ).toThrow(/owing nothing/i);
  });
});
