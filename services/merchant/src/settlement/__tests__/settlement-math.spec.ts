import { describe, expect, it } from 'vitest';
import { nextRunAt, recoverDebts, runDay, totalRun, type OpenDebt, type SettlingPayment } from '../math.js';

// §3f's worked numbers: a 100.00 wallet payment and a 100.00 card payment.
const wallet: SettlingPayment = { grossMinor: 100_00n, feeMinor: 1_50n, reserveMinor: 10_00n, netMinor: 88_50n, pendingRemainingMinor: 88_50n };
const card: SettlingPayment = { grossMinor: 100_00n, feeMinor: 3_20n, reserveMinor: 10_00n, netMinor: 86_80n, pendingRemainingMinor: 86_80n };
const at = (s: string) => new Date(s);

function debt(id: string, kind: OpenDebt['kind'], minor: bigint, created = '2026-10-01T00:00:00Z'): OpenDebt {
  return { id, kind, outstandingMinor: minor, createdAt: at(created) };
}

describe('a settlement run', () => {
  it('settles what the payments left in pending, and states it so the contract equations hold', () => {
    const t = totalRun([wallet, card], [], []);
    expect(t).toMatchObject({
      paymentCount: 2,
      grossMinor: 200_00n,
      feesMinor: 4_70n,
      reserveHeldMinor: 20_00n,
      adjustmentsMinor: 0n,
      settledMinor: 175_30n,
      recoveredLossesMinor: 0n,
      recoveredFeesMinor: 0n,
      reserveReleasedMinor: 0n,
      netMinor: 175_30n,
    });
    expect(t.grossMinor - t.feesMinor - t.reserveHeldMinor - t.adjustmentsMinor).toBe(t.settledMinor);
  });

  it('shows what a refund already drew from pending as an adjustment, not as settled', () => {
    // S25's worked example: a 40.00 refund drew 35.40 from that payment's pending.
    const refunded = { ...wallet, pendingRemainingMinor: 88_50n - 35_40n };
    const t = totalRun([refunded], [], []);
    expect([t.adjustmentsMinor, t.settledMinor]).toEqual([35_40n, 53_10n]);
  });

  it('adds reserves released in the same run to what becomes available', () => {
    const t = totalRun([wallet], [10_00n, 6_00n], []);
    expect(t).toMatchObject({ releaseCount: 2, reserveReleasedMinor: 16_00n, netMinor: 104_50n });
  });

  it('can be a run of releases alone, or of payments refunded in full', () => {
    expect(totalRun([], [10_00n], [])).toMatchObject({ paymentCount: 0, settledMinor: 0n, netMinor: 10_00n });
    expect(totalRun([{ ...card, pendingRemainingMinor: 0n }], [], [])).toMatchObject({ settledMinor: 0n, adjustmentsMinor: 86_80n, netMinor: 0n });
  });

  it('repays debts first — §3f S23: 20.00 of losses and a 15.00 fee out of 88.50', () => {
    const t = totalRun([wallet], [], [debt('fee', 'dispute_fee', 15_00n), debt('loss', 'dispute_loss', 20_00n)]);
    expect(t).toMatchObject({ recoveredLossesMinor: 20_00n, recoveredFeesMinor: 15_00n, netMinor: 53_50n });
    expect(t.recoveries.map((r) => r.debtId)).toEqual(['loss', 'fee']);
  });

  it('refuses buckets that do not add up, or a remainder outside them', () => {
    expect(() => totalRun([{ ...wallet, feeMinor: 2_00n }], [], [])).toThrow();
    expect(() => totalRun([{ ...wallet, pendingRemainingMinor: 90_00n }], [], [])).toThrow();
    expect(() => totalRun([{ ...wallet, pendingRemainingMinor: -1n }], [], [])).toThrow();
    expect(() => totalRun([], [-1n], [])).toThrow();
  });
});

describe('debt recovery', () => {
  it('takes losses before fees, oldest first, and never more than there is', () => {
    const debts = [
      debt('fee-old', 'dispute_fee', 15_00n, '2026-09-01T00:00:00Z'),
      debt('loss-new', 'dispute_loss', 30_00n, '2026-10-02T00:00:00Z'),
      debt('loss-old', 'dispute_loss', 10_00n, '2026-09-15T00:00:00Z'),
    ];
    expect(recoverDebts(25_00n, debts)).toEqual([
      { debtId: 'loss-old', kind: 'dispute_loss', amountMinor: 10_00n },
      { debtId: 'loss-new', kind: 'dispute_loss', amountMinor: 15_00n },
    ]);
    expect(recoverDebts(100_00n, debts).map((r) => [r.debtId, r.amountMinor])).toEqual([
      ['loss-old', 10_00n],
      ['loss-new', 30_00n],
      ['fee-old', 15_00n],
    ]);
    expect(recoverDebts(0n, debts)).toEqual([]);
    expect(recoverDebts(5_00n, [debt('done', 'dispute_loss', 0n)])).toEqual([]);
    expect(() => recoverDebts(-1n, debts)).toThrow();
  });
});

describe('the schedule', () => {
  it('runs once per (sandbox) day', () => {
    const minute = 60_000;
    expect(runDay(at('1970-01-01T00:02:30Z'), minute)).toBe(2);
    expect(nextRunAt(at('1970-01-01T00:02:30Z'), minute).toISOString()).toBe('1970-01-01T00:03:00.000Z');
    expect(runDay(at('2026-10-10T12:00:00Z'), 86_400_000)).toBe(Math.floor(Date.parse('2026-10-10T12:00:00Z') / 86_400_000));
  });
});
