/**
 * A settlement run's arithmetic, as pure functions over bigint minor units —
 * the two equations the `settlement.completed` contract checks and migration
 * 0008's CHECKs hold the stored run to:
 *
 *   gross − fees − reserveHeld − adjustments = settled            (S23's amount)
 *   settled − recoveredLosses − recoveredFees + reserveReleased = net
 *
 * No I/O, so every rule is a table test, and the service only ever stores or
 * posts numbers that already add up.
 */

/** One payment being settled: what it put into the buckets, and what is left of its pending. */
export interface SettlingPayment {
  grossMinor: bigint;
  feeMinor: bigint;
  reserveMinor: bigint;
  netMinor: bigint;
  /** What refunds and freezes have not drawn — the amount this run settles. */
  pendingRemainingMinor: bigint;
}

/** A debt still owed, in recovery order. */
export interface OpenDebt {
  id: string;
  kind: 'dispute_loss' | 'dispute_fee';
  outstandingMinor: bigint;
  createdAt: Date;
}

export interface Recovery {
  debtId: string;
  kind: OpenDebt['kind'];
  amountMinor: bigint;
}

export interface RunTotals {
  paymentCount: number;
  grossMinor: bigint;
  feesMinor: bigint;
  reserveHeldMinor: bigint;
  /** Drawn from these payments' pending by refunds and freezes before they settled. */
  adjustmentsMinor: bigint;
  settledMinor: bigint;
  recoveries: Recovery[];
  recoveredLossesMinor: bigint;
  recoveredFeesMinor: bigint;
  releaseCount: number;
  reserveReleasedMinor: bigint;
  netMinor: bigint;
}

/** The (sandbox) day a moment falls in — the unit of the settlement schedule. */
export function runDay(at: Date, dayMs: number): number {
  return Math.floor(at.getTime() / dayMs);
}

/** When the next day — and with it the next scheduled run — begins. */
export function nextRunAt(now: Date, dayMs: number): Date {
  return new Date((runDay(now, dayMs) + 1) * dayMs);
}

/**
 * Debts repaid out of what a run settles, before anything is paid out (S23):
 * the platform's losses first, then unpaid dispute fees — the order posting
 * schemes §3f gives — and oldest first within each. Never more than was settled.
 */
export function recoverDebts(availableMinor: bigint, debts: readonly OpenDebt[]): Recovery[] {
  if (availableMinor < 0n) throw new Error('recoverDebts: nothing negative to recover from');
  const order = [...debts].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dispute_loss' ? -1 : 1;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });
  const out: Recovery[] = [];
  let left = availableMinor;
  for (const d of order) {
    if (left === 0n) break;
    if (d.outstandingMinor <= 0n) continue;
    const take = d.outstandingMinor < left ? d.outstandingMinor : left;
    out.push({ debtId: d.id, kind: d.kind, amountMinor: take });
    left -= take;
  }
  return out;
}

/**
 * Everything a run states, from the payments it settles, the reserves it
 * releases and the debts it repays. Refuses a payment whose remainder is
 * larger than what it put into pending, which would be money from nowhere.
 */
export function totalRun(settling: readonly SettlingPayment[], releasesMinor: readonly bigint[], debts: readonly OpenDebt[]): RunTotals {
  let gross = 0n;
  let fees = 0n;
  let held = 0n;
  let adjustments = 0n;
  let settled = 0n;
  for (const p of settling) {
    if (p.grossMinor !== p.feeMinor + p.reserveMinor + p.netMinor) throw new Error('totalRun: a payment whose buckets do not add up to its gross');
    if (p.pendingRemainingMinor < 0n || p.pendingRemainingMinor > p.netMinor) throw new Error('totalRun: a pending remainder outside 0..net');
    gross += p.grossMinor;
    fees += p.feeMinor;
    held += p.reserveMinor;
    adjustments += p.netMinor - p.pendingRemainingMinor;
    settled += p.pendingRemainingMinor;
  }
  let released = 0n;
  for (const r of releasesMinor) {
    if (r < 0n) throw new Error('totalRun: a negative reserve release');
    released += r;
  }
  const recoveries = recoverDebts(settled, debts);
  const losses = recoveries.filter((r) => r.kind === 'dispute_loss').reduce((s, r) => s + r.amountMinor, 0n);
  const feeDebts = recoveries.filter((r) => r.kind === 'dispute_fee').reduce((s, r) => s + r.amountMinor, 0n);
  return {
    paymentCount: settling.length,
    grossMinor: gross,
    feesMinor: fees,
    reserveHeldMinor: held,
    adjustmentsMinor: adjustments,
    settledMinor: settled,
    recoveries,
    recoveredLossesMinor: losses,
    recoveredFeesMinor: feeDebts,
    releaseCount: releasesMinor.length,
    reserveReleasedMinor: released,
    netMinor: settled - losses - feeDebts + released,
  };
}
