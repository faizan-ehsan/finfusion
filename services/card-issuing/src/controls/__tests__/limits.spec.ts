import { describe, expect, it } from 'vitest';
import { limitWindowStart } from '../limits.service.js';
import { evaluateControls, type CardFacts, type ControlFacts, type LimitFact } from '../decision.js';

/**
 * Limit windows — the second thing P05 §Testing names, after the control matrix.
 *
 * ## What is tested here, and what deliberately is not
 *
 * `LimitsService` is two things stitched together: an aggregate SQL query that
 * derives usage from the authorizations table, and the window arithmetic that
 * decides which authorizations it reaches. The SQL is exercised for real by
 * `scripts/verify-cards.mjs` against a live database, where it can actually be
 * wrong about Postgres.
 *
 * What is tested here is everything a unit test can be honest about: the window
 * boundary, and how a `LimitFact` turns into a decline. Mocking Drizzle to assert
 * that a query builder was called would test the mock.
 */
describe('rolling windows', () => {
  const now = new Date('2026-09-15T14:30:00.000Z');

  it('daily means the last 24 hours, not since midnight', () => {
    expect(limitWindowStart(now, 1).toISOString()).toBe('2026-09-14T14:30:00.000Z');
  });

  it('monthly means the last 30 days, not the calendar month', () => {
    expect(limitWindowStart(now, 30).toISOString()).toBe('2026-08-16T14:30:00.000Z');
  });

  /*
   * The behaviour the rolling choice exists for.
   *
   * A calendar-day limit resets at midnight, so someone who spends their whole
   * cap at 23:00 has it back an hour later — twice the cap across one evening,
   * which is exactly the pattern a daily limit is meant to stop. A rolling window
   * has no such seam anywhere in the day.
   */
  it('has no seam at midnight', () => {
    const justBefore = new Date('2026-09-15T23:59:00.000Z');
    const justAfter = new Date('2026-09-16T00:01:00.000Z');

    const before = limitWindowStart(justBefore, 1);
    const after = limitWindowStart(justAfter, 1);

    // Two minutes apart in wall-clock time, two minutes apart in window start.
    // A calendar implementation would jump back a whole day here.
    expect(after.getTime() - before.getTime()).toBe(2 * 60 * 1000);
  });

  it('moves forward with the clock, so the window is always the same length', () => {
    const later = new Date(now.getTime() + 60 * 60 * 1000);
    expect(limitWindowStart(later, 1).getTime() - limitWindowStart(now, 1).getTime()).toBe(
      60 * 60 * 1000,
    );
  });
});

// --- How a limit becomes a decline ---------------------------------------------

const card: CardFacts = {
  status: 'active',
  type: 'virtual',
  asset: 'USD',
  expMonth: 12,
  expYear: 2030,
  merchantLock: null,
  singleUseConsumed: false,
};

const openControls: ControlFacts = {
  online: true,
  pos: true,
  atm: true,
  contactless: true,
  international: true,
  blockedMccs: [],
};

const request = {
  amountMinor: 50_00n,
  asset: 'USD',
  mcc: '5411',
  channel: 'online' as const,
  merchantId: 'mrc-daily-grocer',
  merchantCountry: 'PK',
};

const now = new Date('2026-09-15T14:30:00.000Z');
const decide = (limits: LimitFact[], amountMinor = request.amountMinor) =>
  evaluateControls(card, openControls, limits, { ...request, amountMinor }, now);

describe('caps', () => {
  it('approves when the amount fits under the cap', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: null, capMinor: 500_00n, usedMinor: 100_00n },
    ];
    expect(decide(limits).approved).toBe(true);
  });

  /*
   * The boundary, both sides.
   *
   * `used + amount <= cap` and `used + amount > cap` are one character apart in
   * the implementation and a whole class of complaint apart for the user. Spending
   * exactly to your limit must work — a cap of 500 that refuses the five-hundredth
   * rupee is a cap of 499 with a confusing name.
   */
  it('allows spending exactly to the cap', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: null, capMinor: 150_00n, usedMinor: 100_00n },
    ];
    expect(decide(limits).approved).toBe(true);
  });

  it('declines one minor unit over', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: null, capMinor: 149_99n, usedMinor: 100_00n },
    ];
    const d = decide(limits);
    expect(d.approved).toBe(false);
    expect(d.code).toBe('limit_exceeded');
  });

  it('counts what is already used, not just this purchase', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: null, capMinor: 100_00n, usedMinor: 90_00n },
    ];
    // 50.00 alone is well under a 100.00 cap; 90.00 already spent is what
    // decides it. A cap checked against the request alone would approve this.
    expect(decide(limits).approved).toBe(false);
  });

  it('checks every window, not the first one that fits', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: null, capMinor: 500_00n, usedMinor: 0n },
      { window: 'monthly', mcc: null, capMinor: 60_00n, usedMinor: 55_00n },
    ];
    // Comfortably inside the daily cap, over the monthly one.
    expect(decide(limits).approved).toBe(false);
  });

  it('applies an MCC cap only to its own MCC', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: '7995', capMinor: 10_00n, usedMinor: 9_00n },
    ];
    // The request is 5411 (groceries). A gambling cap must not touch it.
    expect(decide(limits).approved).toBe(true);
  });

  it('enforces an MCC cap when the MCC matches', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: '5411', capMinor: 10_00n, usedMinor: 9_00n },
    ];
    expect(decide(limits).approved).toBe(false);
  });

  it('approves anything when no limits are set', () => {
    expect(decide([], 999_999_00n).approved).toBe(true);
  });

  /*
   * A zero cap is a real decline, not "no limit".
   *
   * The UI sends an *absent* limit to mean "no limit" precisely so this stays
   * unambiguous — a cap of zero is someone who has deliberately stopped the card
   * in that window, and treating it as unlimited would be the worst possible
   * reading of their intent.
   */
  it('treats a zero cap as a hard stop', () => {
    const limits: LimitFact[] = [{ window: 'daily', mcc: null, capMinor: 0n, usedMinor: 0n }];
    expect(decide(limits, 1n).approved).toBe(false);
  });

  /*
   * Amounts are bigints all the way through (ADR-006). A cap past 2^53 has to
   * behave, because the moment anything parses one of these to a double the
   * comparison silently becomes approximate.
   */
  it('compares exactly past 2^53', () => {
    const huge = 9_007_199_254_740_993n; // 2^53 + 1
    const limits: LimitFact[] = [{ window: 'daily', mcc: null, capMinor: huge, usedMinor: huge }];
    expect(decide(limits, 1n).approved).toBe(false);
  });
});
