import type { disputeItems, disputes } from '../db/schema.js';
import { major } from '../acquiring/common.js';

export type DisputeRow = typeof disputes.$inferSelect;
export type DisputeItemRow = typeof disputeItems.$inferSelect;

/** Who is reading, because each side sees the thread a little differently. */
export type DisputeViewer = 'merchant' | 'customer' | 'platform';

const ACTIVE = new Set(['open', 'evidence', 'review']);

/**
 * A dispute as each side sees it. The amounts are the same for everyone — the
 * customer is entitled to know what is held for their claim — but the money's
 * plumbing (which bucket was frozen, the ledger entries) is the business's and
 * the reviewer's, not the customer's.
 */
export function disputeView(d: DisputeRow, scale: number, viewer: DisputeViewer, extra: { merchantName?: string } = {}) {
  const m = (v: string | bigint | null | undefined) => major(v ?? '0', scale)!;
  const frozen = BigInt(d.frozenReserveMinor) + BigInt(d.frozenPendingMinor) + BigInt(d.frozenSettledMinor);
  const active = ACTIVE.has(d.state);
  const base = {
    id: d.id,
    object: 'dispute' as const,
    mode: d.mode,
    paymentId: d.paymentId,
    source: d.source,
    reasonCode: d.reasonCode,
    reason: d.reason,
    state: d.state,
    active,
    method: d.method,
    asset: d.asset,
    amount: m(d.amountMinor),
    evidenceDueAt: d.evidenceDueAt.toISOString(),
    submittedAt: d.submittedAt?.toISOString() ?? null,
    outcome: active ? null : d.state,
    decidedBy: d.decidedBy,
    decisionNote: d.decisionNote,
    createdAt: d.createdAt.toISOString(),
    resolvedAt: d.resolvedAt?.toISOString() ?? null,
    ...(extra.merchantName ? { merchant: { id: d.merchantId, name: extra.merchantName } } : {}),
  };
  if (viewer === 'customer') {
    return {
      ...base,
      /** What comes back to the customer if they win: the whole amount. */
      repaid: d.state === 'lost' ? m(d.amountMinor) : m(0n),
    };
  }
  return {
    ...base,
    customerUserId: d.customerUserId,
    chargebackId: d.chargebackId,
    money: {
      /** Held from the business while it is decided (S26). */
      frozen: m(frozen),
      frozenFrom: { reserve: m(d.frozenReserveMinor), pending: m(d.frozenPendingMinor), settled: m(d.frozenSettledMinor) },
      /** The proportional fee: never frozen, returned from income if the business loses. */
      feeBack: m(d.feeBackMinor),
      /** What the business could not cover; owed if it loses (ADR-014 §4). */
      unfrozen: m(d.unfrozenMinor),
      releasedTo:
        d.releasedSettledMinor === null
          ? null
          : { reserve: m(d.releasedReserveMinor), pending: m(d.releasedPendingMinor), settled: m(d.releasedSettledMinor) },
      repaid: d.state === 'lost' ? m(d.amountMinor) : m(0n),
      disputeFee: m(d.disputeFeeMinor),
      disputeFeePaid: m(d.feePaidMinor),
      state: d.moneyState,
      entries: {
        freeze: d.freezeEntryId,
        release: d.releaseEntryId,
        loss: d.lossEntryId,
        fee: d.feeEntryId,
      },
    },
  };
}

export function disputeItemView(i: DisputeItemRow) {
  return {
    id: i.id,
    party: i.party,
    kind: i.kind,
    body: i.body,
    file: i.kind === 'file' ? { name: i.fileName, contentType: i.contentType, size: i.sizeBytes } : null,
    state: i.kind === 'state' ? { from: i.stateFrom, to: i.stateTo } : null,
    createdAt: i.createdAt.toISOString(),
  };
}
