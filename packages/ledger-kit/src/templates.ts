import { coa } from './accounts.js';
import type { LedgerEntryInput } from './entry.js';

/**
 * The five fundamental posting schemes (S1–S5) from
 * roadmap/10-chart-of-accounts-and-posting-schemes.md. Every template returns
 * a balanced LedgerEntryInput; the ledger re-validates balance on write.
 */
export const templates = {
  /** S1 — Demo funding: treasury → user AVAILABLE. */
  demoFunding(userId: string, asset: string, amountMinor: bigint, idem: string): LedgerEntryInput {
    return {
      type: 'demo_funding',
      idempotencyKey: idem,
      metadata: { userId, asset, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.demoTreasury(asset), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },

  /** S2 — Internal P2P transfer with optional fee. */
  p2pTransfer(
    fromUserId: string,
    toUserId: string,
    asset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    idem: string,
  ): LedgerEntryInput {
    const net = amountMinor - feeMinor;
    // Guard (invariant I2): every posting amount must be strictly positive, so a
    // fee can never consume the whole transfer.
    if (net <= 0n) {
      throw new Error(`p2pTransfer: fee (${feeMinor}) must be less than amount (${amountMinor})`);
    }
    return {
      type: 'p2p_transfer',
      idempotencyKey: idem,
      metadata: { fromUserId, toUserId, asset, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.user(fromUserId, asset, 'AVAILABLE'), direction: 'DR', amountMinor },
        { account: coa.user(toUserId, asset, 'AVAILABLE'), direction: 'CR', amountMinor: net },
        ...(feeMinor > 0n
          ? [{ account: coa.fees('P2P', asset), direction: 'CR' as const, amountMinor: feeMinor }]
          : []),
      ],
    };
  },

  /**
   * S3 — FX conversion, two balanced entries (one per asset leg) sharing one
   * logical conversion. Spread is recognized as INCOME:FEES:FX on the target leg.
   */
  fxConvert(
    userId: string,
    fromAsset: string,
    toAsset: string,
    fromMinor: bigint,
    grossToMinor: bigint,
    feeToMinor: bigint,
    idem: string,
    quoteId: string,
  ): [LedgerEntryInput, LedgerEntryInput] {
    const netToUser = grossToMinor - feeToMinor;
    // Guard (invariant I2): the spread can never swallow the entire proceeds.
    if (netToUser <= 0n) {
      throw new Error(`fxConvert: fee (${feeToMinor}) must be less than gross (${grossToMinor})`);
    }
    const meta = { userId, fromAsset, toAsset, quoteId };
    return [
      {
        type: 'fx_convert_out',
        idempotencyKey: `${idem}:out`,
        metadata: meta,
        postings: [
          { account: coa.user(userId, fromAsset, 'AVAILABLE'), direction: 'DR', amountMinor: fromMinor },
          { account: coa.clearing('FX', fromAsset), direction: 'CR', amountMinor: fromMinor },
        ],
      },
      {
        type: 'fx_convert_in',
        idempotencyKey: `${idem}:in`,
        metadata: meta,
        postings: [
          { account: coa.clearing('FX', toAsset), direction: 'DR', amountMinor: grossToMinor },
          { account: coa.user(userId, toAsset, 'AVAILABLE'), direction: 'CR', amountMinor: netToUser },
          ...(feeToMinor > 0n
            ? [{ account: coa.fees('FX', toAsset), direction: 'CR' as const, amountMinor: feeToMinor }]
            : []),
        ],
      },
    ];
  },

  /** S4 — Standalone fee charge. */
  fee(userId: string, domain: string, asset: string, amountMinor: bigint, idem: string): LedgerEntryInput {
    return {
      type: 'fee',
      idempotencyKey: idem,
      metadata: { userId, domain, asset },
      postings: [
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR', amountMinor },
        { account: coa.fees(domain, asset), direction: 'CR', amountMinor },
      ],
    };
  },

  /** S5a — Hold: AVAILABLE → HELD. */
  hold(userId: string, asset: string, amountMinor: bigint, idem: string, ref?: string): LedgerEntryInput {
    return {
      type: 'hold',
      idempotencyKey: idem,
      metadata: { userId, asset, ref },
      postings: [
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'HELD'), direction: 'CR', amountMinor },
      ],
    };
  },

  /** S5b — Release: HELD → AVAILABLE. */
  release(userId: string, asset: string, amountMinor: bigint, idem: string, ref?: string): LedgerEntryInput {
    return {
      type: 'release',
      idempotencyKey: idem,
      metadata: { userId, asset, ref },
      postings: [
        { account: coa.user(userId, asset, 'HELD'), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },
};
