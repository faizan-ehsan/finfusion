import type { merchantDebts, settlements, withdrawals } from '../db/schema.js';
import { major } from '../acquiring/common.js';

export type SettlementRow = typeof settlements.$inferSelect;
export type WithdrawalRow = typeof withdrawals.$inferSelect;
export type DebtRow = typeof merchantDebts.$inferSelect;

/** A real day. Anything shorter is the sandbox clock (ADR-014 §6), and every view says so. */
export const REAL_DAY_SECONDS = 86_400;

/**
 * A settlement run as a merchant sees it — portal and server API alike. Every
 * figure is one of the two equations the run was stored under (migration 0008):
 *
 *   gross − fees − reserveHeld − adjustments = settled
 *   settled − recovered + reserveReleased     = net
 *
 * so a statement built from these lines adds up by construction, and
 * `daySeconds` says what "T+2" meant when it ran.
 */
export function settlementView(s: SettlementRow, scale: number) {
  const recoveredLosses = BigInt(s.recoveredLossesMinor);
  const recoveredFees = BigInt(s.recoveredFeesMinor);
  const runDay = Number(s.runDay);
  return {
    id: s.id,
    object: 'settlement' as const,
    mode: s.mode,
    asset: s.asset,
    status: s.status,
    /** `schedule`: the daily run. `test`: run on demand in the sandbox. */
    trigger: s.trigger,
    /** The start of the (sandbox) day this run belongs to. */
    runDate: new Date(runDay * s.daySeconds * 1000).toISOString(),
    paymentCount: s.paymentCount,
    releaseCount: s.releaseCount,
    gross: major(s.grossMinor, scale)!,
    fees: major(s.feesMinor, scale)!,
    reserveHeld: major(s.reserveHeldMinor, scale)!,
    /** Already drawn from these payments by refunds and dispute freezes before they settled. */
    adjustments: major(s.adjustmentsMinor, scale)!,
    settled: major(s.settledMinor, scale)!,
    recovered: {
      total: major(recoveredLosses + recoveredFees, scale)!,
      disputeLosses: major(recoveredLosses, scale)!,
      disputeFees: major(recoveredFees, scale)!,
    },
    reserveReleased: major(s.reserveReleasedMinor, scale)!,
    /** What became available — withdrawable, and what refunds draw on once a payment has settled. */
    net: major(s.netMinor, scale)!,
    entryId: s.entryId,
    daySeconds: s.daySeconds,
    accelerated: s.daySeconds !== REAL_DAY_SECONDS,
    createdAt: s.createdAt.toISOString(),
    completedAt: s.completedAt?.toISOString() ?? null,
  };
}

export type SettlementView = ReturnType<typeof settlementView>;

export function withdrawalView(w: WithdrawalRow, scale: number) {
  return {
    id: w.id,
    object: 'withdrawal' as const,
    mode: w.mode,
    asset: w.asset,
    amount: major(w.amountMinor, scale)!,
    status: w.status,
    /** Always the owner's own FinFusion wallet (S29); a bank payout is then theirs to make from it. */
    destination: 'owner_wallet' as const,
    requestedBy: w.requestedBy,
    entryId: w.entryId,
    failure: w.failureCode ? { code: w.failureCode, message: w.failureMessage } : null,
    createdAt: w.createdAt.toISOString(),
    completedAt: w.completedAt?.toISOString() ?? null,
  };
}

export function debtView(d: DebtRow, scale: number) {
  const amount = BigInt(d.amountMinor);
  const recovered = BigInt(d.recoveredMinor);
  return {
    id: d.id,
    object: 'debt' as const,
    kind: d.kind,
    /** The dispute it came from. */
    sourceId: d.sourceId,
    asset: d.asset,
    amount: major(amount, scale)!,
    recovered: major(recovered, scale)!,
    outstanding: major(amount - recovered, scale)!,
    createdAt: d.createdAt.toISOString(),
    recoveredAt: d.recoveredAt?.toISOString() ?? null,
  };
}
