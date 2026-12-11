import { DomainError, ErrorCode } from '@finfusion/dto';

/**
 * Split arithmetic (M03 §10 names "split math" as a unit-test target).
 *
 * The whole job is one property: **the shares must sum to the total exactly**.
 * A split that loses a minor unit means the organiser collects less than the
 * bill; one that gains a unit means somebody paid for air. Both are silent,
 * both compound, and both are trivially avoidable with integer arithmetic —
 * which is why nothing here ever divides in floating point.
 */

export type SplitMethod = 'even' | 'custom' | 'shares';

export interface SplitInput {
  /** Total to divide, in integer minor units. */
  totalMinor: bigint;
  /** One entry per participant, in the order the organiser listed them. */
  participants: Array<{
    /** Required for `custom`: this participant's exact share, minor units. */
    amountMinor?: bigint;
    /** Required for `shares`: relative weight (e.g. 2 for a couple). */
    shares?: number;
  }>;
  method: SplitMethod;
}

/**
 * Divides `totalMinor` among participants and returns each share.
 *
 * Guarantees, for every method:
 *  - `sum(shares) === totalMinor`, exactly
 *  - every share is > 0 (a participant who owes nothing is not a participant)
 *  - the result is deterministic for a given input order
 */
export function splitAmounts(input: SplitInput): bigint[] {
  const n = input.participants.length;
  if (n === 0) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A split needs at least one participant', [
      { field: 'participants', issue: 'empty' },
    ]);
  }
  if (input.totalMinor <= 0n) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Split total must be greater than zero', [
      { field: 'amount', issue: 'must_be_positive' },
    ]);
  }

  const shares =
    input.method === 'custom'
      ? customShares(input)
      : input.method === 'shares'
        ? weightedShares(input)
        : evenShares(input.totalMinor, n);

  assertExact(shares, input.totalMinor);
  return shares;
}

/**
 * Even split. `base = total / n`, and the `total % n` leftover minor units go to
 * the participants listed **first**.
 *
 * Distributing the remainder one unit at a time keeps every share within a
 * single minor unit of every other. The obvious alternative — handing the whole
 * remainder to one person — can put them up to n-1 units out, which on a large
 * bill split many ways is a visible unfairness rather than a rounding artefact.
 * Order-dependence is the price, and it is why the order is the organiser's.
 */
function evenShares(totalMinor: bigint, n: number): bigint[] {
  const count = BigInt(n);
  const base = totalMinor / count;
  const remainder = totalMinor % count;

  if (base === 0n && remainder < count) {
    // e.g. 2 minor units among 3 people: somebody would owe nothing.
    throw new DomainError(
      ErrorCode.VALIDATION_ERROR,
      `${totalMinor} cannot be split ${n} ways — each share would round to zero`,
      [{ field: 'participants', issue: 'too_many_for_amount' }],
    );
  }

  return Array.from({ length: n }, (_, i) => (BigInt(i) < remainder ? base + 1n : base));
}

/** Custom amounts: the organiser typed each share, so they must add up. */
function customShares(input: SplitInput): bigint[] {
  const shares = input.participants.map((p, i) => {
    if (p.amountMinor === undefined) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Participant ${i + 1} has no amount`,
        [{ field: `participants[${i}].amount`, issue: 'required_for_custom_split' }],
      );
    }
    return p.amountMinor;
  });
  // Checked here rather than left to assertExact so the message names the
  // actual problem: the organiser's numbers, not an internal miscalculation.
  const sum = shares.reduce((a, b) => a + b, 0n);
  if (sum !== input.totalMinor) {
    throw new DomainError(
      ErrorCode.VALIDATION_ERROR,
      `Shares add up to ${sum} but the total is ${input.totalMinor}`,
      [{ field: 'participants', issue: 'shares_do_not_sum_to_total' }],
    );
  }
  return shares;
}

/**
 * Weighted split (a couple counts as two, a big eater counts as three).
 *
 * Largest-remainder allocation: give everyone the floor of their exact share,
 * then hand out the leftover units to whoever was rounded down hardest. Plain
 * flooring would drop up to `n-1` units on the floor; this places every one of
 * them, and places them where the rounding hurt most.
 */
function weightedShares(input: SplitInput): bigint[] {
  const weights = input.participants.map((p, i) => {
    const w = p.shares;
    if (w === undefined || !Number.isInteger(w) || w <= 0) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Participant ${i + 1} needs a positive whole number of shares`,
        [{ field: `participants[${i}].shares`, issue: 'must_be_positive_integer' }],
      );
    }
    return BigInt(w);
  });

  const totalWeight = weights.reduce((a, b) => a + b, 0n);
  const floors = weights.map((w) => (input.totalMinor * w) / totalWeight);
  let allocated = floors.reduce((a, b) => a + b, 0n);
  let leftover = input.totalMinor - allocated;

  // Remainder of the exact division, per participant — bigger means rounded
  // down harder, so they get the next spare unit.
  const remainders = weights.map((w, i) => ({
    i,
    rem: (input.totalMinor * w) % totalWeight,
  }));
  // Ties break on the earlier participant, keeping the result deterministic.
  remainders.sort((a, b) => (b.rem === a.rem ? a.i - b.i : b.rem > a.rem ? 1 : -1));

  const out = [...floors];
  for (const { i } of remainders) {
    if (leftover <= 0n) break;
    out[i] = out[i] + 1n;
    leftover -= 1n;
    allocated += 1n;
  }

  if (out.some((s) => s <= 0n)) {
    throw new DomainError(
      ErrorCode.VALIDATION_ERROR,
      'Those weights would leave someone owing nothing',
      [{ field: 'participants', issue: 'share_rounds_to_zero' }],
    );
  }
  return out;
}

/**
 * Last line of defence. Every path above already guarantees this; the check
 * stays because the cost of being wrong is money that quietly does not add up,
 * and the cost of checking is one addition.
 */
function assertExact(shares: bigint[], totalMinor: bigint): void {
  const sum = shares.reduce((a, b) => a + b, 0n);
  if (sum !== totalMinor) {
    throw new Error(`split produced ${sum} but the total is ${totalMinor}`);
  }
  if (shares.some((s) => s <= 0n)) {
    throw new Error('split produced a non-positive share');
  }
}
