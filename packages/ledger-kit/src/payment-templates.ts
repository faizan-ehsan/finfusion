import { coa } from './accounts.js';
import type { LedgerEntryInput } from './entry.js';

/**
 * Payments posting schemes S6–S9 (M03), documented with worked numbers in
 * `docs/posting-schemes.md` §3b.
 *
 * P2P send deliberately reuses S2 from `templates.ts` rather than getting its
 * own scheme — it is the same movement, and duplicating it would mean two
 * places to keep balanced.
 *
 * Every template returns a balanced `LedgerEntryInput`; the ledger re-validates
 * balance, positivity and per-asset totals on write, so these are a convenience
 * and never the last line of defence.
 */

/** Stable idempotency keys — the same transfer must never post a stage twice. */
export const paymentIdem = {
  transferInit: (transferId: string) => `bank-transfer:${transferId}:init`,
  transferSettle: (transferId: string) => `bank-transfer:${transferId}:settle`,
  transferReturn: (transferId: string) => `bank-transfer:${transferId}:return`,
  linkPay: (linkId: string, paymentId: string) => `link-pay:${linkId}:${paymentId}`,
};

export const paymentTemplates = {
  /**
   * S6 — Bank transfer initiated. Reserves **amount + fee**, not just the
   * amount: otherwise the user could spend the remainder while the wire is in
   * flight and leave nothing to charge the fee against at settlement.
   */
  bankTransferInitiate(
    userId: string,
    asset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    transferId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('bankTransferInitiate: amount must be positive');
    if (feeMinor < 0n) throw new Error('bankTransferInitiate: fee cannot be negative');
    const gross = amountMinor + feeMinor;
    return {
      type: 'bank_transfer_initiate',
      idempotencyKey: paymentIdem.transferInit(transferId),
      metadata: { userId, asset, transferId, amountMinor: amountMinor.toString(), feeMinor: feeMinor.toString() },
      postings: [
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR', amountMinor: gross },
        { account: coa.user(userId, asset, 'HELD'), direction: 'CR', amountMinor: gross },
      ],
    };
  },

  /**
   * S7 — Bank transfer settled: the held gross leaves the platform into the
   * rail's settlement account, and the fee is recognised as income **here** —
   * never at initiation, so a returned transfer costs the user nothing.
   */
  bankTransferSettle(
    userId: string,
    asset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    transferId: string,
    rail: 'instant' | 'wire',
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('bankTransferSettle: amount must be positive');
    if (feeMinor < 0n) throw new Error('bankTransferSettle: fee cannot be negative');
    const gross = amountMinor + feeMinor;
    const context = rail === 'wire' ? 'WIRE' : 'INSTANT';
    return {
      type: 'bank_transfer_settle',
      idempotencyKey: paymentIdem.transferSettle(transferId),
      metadata: { userId, asset, transferId, rail },
      postings: [
        { account: coa.user(userId, asset, 'HELD'), direction: 'DR', amountMinor: gross },
        { account: coa.settlement(context, asset), direction: 'CR', amountMinor },
        ...(feeMinor > 0n
          ? [{ account: coa.fees(context, asset), direction: 'CR' as const, amountMinor: feeMinor }]
          : []),
      ],
    };
  },

  /**
   * S8 — Bank transfer returned. The **entire gross** goes back, fee included:
   * a transfer that never arrived must not cost anything.
   */
  bankTransferReturn(
    userId: string,
    asset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    transferId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('bankTransferReturn: amount must be positive');
    if (feeMinor < 0n) throw new Error('bankTransferReturn: fee cannot be negative');
    const gross = amountMinor + feeMinor;
    return {
      type: 'bank_transfer_return',
      idempotencyKey: paymentIdem.transferReturn(transferId),
      metadata: { userId, asset, transferId },
      postings: [
        { account: coa.user(userId, asset, 'HELD'), direction: 'DR', amountMinor: gross },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor: gross },
      ],
    };
  },

  /**
   * S9 — Payment link paid by an unauthenticated guest.
   *
   * A guest has no wallet to debit, so funds enter through a clearing account
   * standing for "received from outside on behalf of this link". A *registered*
   * payer uses the ordinary S2 transfer instead.
   */
  linkPaidByGuest(
    payeeUserId: string,
    asset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    linkId: string,
    paymentId: string,
  ): LedgerEntryInput {
    const net = amountMinor - feeMinor;
    // Invariant I2: every posting is strictly positive, so a fee can never
    // consume the whole payment.
    if (net <= 0n) {
      throw new Error(`linkPaidByGuest: fee (${feeMinor}) must be less than amount (${amountMinor})`);
    }
    return {
      type: 'link_paid_guest',
      idempotencyKey: paymentIdem.linkPay(linkId, paymentId),
      metadata: { payeeUserId, asset, linkId, paymentId },
      postings: [
        { account: coa.clearing('GUEST', asset), direction: 'DR', amountMinor },
        { account: coa.user(payeeUserId, asset, 'AVAILABLE'), direction: 'CR', amountMinor: net },
        ...(feeMinor > 0n
          ? [{ account: coa.fees('LINK', asset), direction: 'CR' as const, amountMinor: feeMinor }]
          : []),
      ],
    };
  },
};
