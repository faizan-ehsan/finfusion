import { coa, type AccountRef } from './accounts.js';
import type { LedgerEntryInput, LedgerPosting } from './entry.js';

/**
 * Merchant posting schemes S21–S29 (M06), specified with worked numbers in
 * `docs/posting-schemes.md` §3f — written in P6.0, before the merchant service
 * existed — and decided in ADR-014.
 *
 * ## These templates take amounts, they do not compute them
 *
 * The fee, the reserve and the bucket split of a refund or a freeze are
 * *decisions* (ADR-014: pricing by method, per-payment remainders, the draw
 * order). They live in the merchant service, beside the rows they are computed
 * from, and are tested there. What lives here is the *shape* of each movement:
 * which accounts, which sides, and the checks that make a malformed split
 * impossible to post — every template asserts its parts add up before it
 * returns, so a split that does not balance is a local exception pointing at
 * the caller rather than a 409 from the ledger.
 *
 * ## Zero legs are omitted
 *
 * I2 forbids a zero posting. A fee that rounds to nothing, a payment whose
 * reserve has already been fully drawn — the leg is left out, never posted as
 * zero. `legs()` below is the one place that happens.
 */

/** Stable keys, derived from the row, so a replay can never post twice. */
export const merchantIdem = {
  payment: (paymentId: string) => `merchant-pay:${paymentId}`,
  settle: (settlementId: string) => `merchant-settle:${settlementId}`,
  reserveRelease: (paymentId: string) => `merchant-reserve-release:${paymentId}`,
  refund: (refundId: string) => `merchant-refund:${refundId}`,
  refundReversal: (refundId: string) => `merchant-refund-reversal:${refundId}`,
  disputeFreeze: (disputeId: string) => `merchant-dispute-freeze:${disputeId}`,
  disputeRelease: (disputeId: string) => `merchant-dispute-release:${disputeId}`,
  disputeLoss: (disputeId: string) => `merchant-dispute-loss:${disputeId}`,
  disputeFee: (disputeId: string) => `merchant-dispute-fee:${disputeId}`,
  withdraw: (withdrawalId: string) => `merchant-withdraw:${withdrawalId}`,
};

/** The card network's settlement position — the same one S17/S19/S20 use. */
const CARD_RAIL = 'CARD';
const FEE_DOMAIN = 'MERCHANT';

/** Where a customer's money comes from, or goes back to. */
export type CustomerSide = { kind: 'wallet'; userId: string } | { kind: 'card' };

/** How a refund or a freeze is drawn from one payment's buckets, and `SETTLED`. */
export interface BucketSplit {
  /** Drawn from that payment's remaining reserve. */
  reserveMinor: bigint;
  /** Drawn from that payment's remaining pending settlement. */
  pendingMinor: bigint;
  /** Drawn from the merchant's available (`SETTLED`) balance. */
  settledMinor: bigint;
}

function legs(...candidates: Array<[AccountRef, 'DR' | 'CR', bigint]>): LedgerPosting[] {
  return candidates
    .filter(([, , amount]) => {
      if (amount < 0n) throw new Error('merchant template: a leg cannot be negative');
      return amount > 0n;
    })
    .map(([account, direction, amountMinor]) => ({ account, direction, amountMinor }));
}

function customerAccount(side: CustomerSide, asset: string): AccountRef {
  return side.kind === 'wallet' ? coa.user(side.userId, asset, 'AVAILABLE') : coa.settlement(CARD_RAIL, asset);
}

function positive(name: string, amount: bigint): void {
  if (amount <= 0n) throw new Error(`${name}: amount must be positive`);
}

function splitTotal(split: BucketSplit): bigint {
  return split.reserveMinor + split.pendingMinor + split.settledMinor;
}

export interface PaymentAmounts {
  paymentId: string;
  merchantId: string;
  asset: string;
  grossMinor: bigint;
  feeMinor: bigint;
  reserveMinor: bigint;
}

function paymentCredits(p: PaymentAmounts): Array<[AccountRef, 'DR' | 'CR', bigint]> {
  const net = p.grossMinor - p.feeMinor - p.reserveMinor;
  if (p.feeMinor < 0n || p.reserveMinor < 0n) throw new Error('merchant payment: fee and reserve cannot be negative');
  if (net < 0n) throw new Error('merchant payment: fee + reserve exceed the gross');
  return [
    [coa.merchant(p.merchantId, p.asset, 'PENDING_SETTLEMENT'), 'CR', net],
    [coa.merchant(p.merchantId, p.asset, 'RESERVE'), 'CR', p.reserveMinor],
    [coa.fees(FEE_DOMAIN, p.asset), 'CR', p.feeMinor],
  ];
}

export const merchantTemplates = {
  /** S21 — a customer pays a merchant from their FinFusion wallet. */
  paymentFromWallet(p: PaymentAmounts & { customerId: string }): LedgerEntryInput {
    positive('merchant wallet payment', p.grossMinor);
    return {
      type: 'merchant_payment_wallet',
      idempotencyKey: merchantIdem.payment(p.paymentId),
      metadata: {
        paymentId: p.paymentId,
        merchantId: p.merchantId,
        customerId: p.customerId,
        grossMinor: p.grossMinor.toString(),
        feeMinor: p.feeMinor.toString(),
        reserveMinor: p.reserveMinor.toString(),
      },
      postings: legs([coa.user(p.customerId, p.asset, 'AVAILABLE'), 'DR', p.grossMinor], ...paymentCredits(p)),
    };
  },

  /**
   * S22 — the acquiring leg of a card payment, posted after the card service's
   * S17 capture has moved the cardholder's money to the network position. On an
   * on-us payment the two net `SETTLEMENT:CARD` to zero.
   */
  paymentByCard(p: PaymentAmounts & { captureId: string }): LedgerEntryInput {
    positive('merchant card payment', p.grossMinor);
    return {
      type: 'merchant_payment_card',
      idempotencyKey: merchantIdem.payment(p.paymentId),
      metadata: {
        paymentId: p.paymentId,
        merchantId: p.merchantId,
        captureId: p.captureId,
        grossMinor: p.grossMinor.toString(),
        feeMinor: p.feeMinor.toString(),
        reserveMinor: p.reserveMinor.toString(),
      },
      postings: legs([coa.settlement(CARD_RAIL, p.asset), 'DR', p.grossMinor], ...paymentCredits(p)),
    };
  },

  /**
   * S23 — settlement. Pending becomes available, after repaying any debt the
   * merchant owes from a lost dispute they could not cover.
   */
  settle(input: {
    settlementId: string;
    merchantId: string;
    asset: string;
    amountMinor: bigint;
    /** Repays platform losses booked by S28 shortfalls. */
    recoverLossesMinor?: bigint;
    /** Repays dispute fees the merchant could not pay at the time. */
    recoverFeesMinor?: bigint;
  }): LedgerEntryInput {
    positive('merchant settlement', input.amountMinor);
    const losses = input.recoverLossesMinor ?? 0n;
    const fees = input.recoverFeesMinor ?? 0n;
    const toSettled = input.amountMinor - losses - fees;
    if (toSettled < 0n) throw new Error('merchant settlement: recovery exceeds the amount settled');
    return {
      type: 'merchant_settlement',
      idempotencyKey: merchantIdem.settle(input.settlementId),
      metadata: {
        settlementId: input.settlementId,
        merchantId: input.merchantId,
        amountMinor: input.amountMinor.toString(),
        recoveredLossesMinor: losses.toString(),
        recoveredFeesMinor: fees.toString(),
      },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'PENDING_SETTLEMENT'), 'DR', input.amountMinor],
        [coa.losses('DISPUTES', input.asset), 'CR', losses],
        [coa.fees(FEE_DOMAIN, input.asset), 'CR', fees],
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'CR', toSettled],
      ),
    };
  },

  /** S24 — one payment's reserve, released after 90 (sandbox) days. */
  releaseReserve(input: { paymentId: string; merchantId: string; asset: string; amountMinor: bigint }): LedgerEntryInput {
    positive('merchant reserve release', input.amountMinor);
    return {
      type: 'merchant_reserve_release',
      idempotencyKey: merchantIdem.reserveRelease(input.paymentId),
      metadata: { paymentId: input.paymentId, merchantId: input.merchantId, amountMinor: input.amountMinor.toString() },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'RESERVE'), 'DR', input.amountMinor],
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'CR', input.amountMinor],
      ),
    };
  },

  /**
   * S25 — a refund. The fee comes back in proportion (ADR-014 §2); the rest is
   * drawn from that payment's reserve and pending, then `SETTLED`.
   */
  refund(input: {
    refundId: string;
    paymentId: string;
    merchantId: string;
    asset: string;
    amountMinor: bigint;
    feeBackMinor: bigint;
    split: BucketSplit;
    to: CustomerSide;
  }): LedgerEntryInput {
    positive('merchant refund', input.amountMinor);
    if (input.feeBackMinor + splitTotal(input.split) !== input.amountMinor) {
      throw new Error('merchant refund: fee back + bucket split must equal the refund');
    }
    return {
      type: 'merchant_refund',
      idempotencyKey: merchantIdem.refund(input.refundId),
      metadata: {
        refundId: input.refundId,
        paymentId: input.paymentId,
        merchantId: input.merchantId,
        amountMinor: input.amountMinor.toString(),
        feeBackMinor: input.feeBackMinor.toString(),
      },
      postings: legs(
        [coa.fees(FEE_DOMAIN, input.asset), 'DR', input.feeBackMinor],
        [coa.merchant(input.merchantId, input.asset, 'RESERVE'), 'DR', input.split.reserveMinor],
        [coa.merchant(input.merchantId, input.asset, 'PENDING_SETTLEMENT'), 'DR', input.split.pendingMinor],
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'DR', input.split.settledMinor],
        [customerAccount(input.to, input.asset), 'CR', input.amountMinor],
      ),
    };
  },

  /**
   * S25r — a card refund the network refused after S25 posted: S25 exactly
   * undone, bucket by bucket, so the merchant is where they were and the
   * network position nets to zero again.
   *
   * Only a card refund needs it. A wallet refund is one entry (S25 credits the
   * customer directly); a card refund is two — S25 moves the money to
   * `SETTLEMENT:CARD`, then the card service returns it to the cardholder —
   * and when the second is refused for good (the capture was already charged
   * back), the first must not stand on its own.
   */
  refundReversal(input: {
    refundId: string;
    paymentId: string;
    merchantId: string;
    asset: string;
    amountMinor: bigint;
    feeBackMinor: bigint;
    split: BucketSplit;
  }): LedgerEntryInput {
    positive('merchant refund reversal', input.amountMinor);
    if (input.feeBackMinor + splitTotal(input.split) !== input.amountMinor) {
      throw new Error('merchant refund reversal: fee back + bucket split must equal the refund');
    }
    return {
      type: 'merchant_refund_reversal',
      idempotencyKey: merchantIdem.refundReversal(input.refundId),
      metadata: {
        refundId: input.refundId,
        paymentId: input.paymentId,
        merchantId: input.merchantId,
        amountMinor: input.amountMinor.toString(),
      },
      postings: legs(
        [coa.settlement(CARD_RAIL, input.asset), 'DR', input.amountMinor],
        [coa.fees(FEE_DOMAIN, input.asset), 'CR', input.feeBackMinor],
        [coa.merchant(input.merchantId, input.asset, 'RESERVE'), 'CR', input.split.reserveMinor],
        [coa.merchant(input.merchantId, input.asset, 'PENDING_SETTLEMENT'), 'CR', input.split.pendingMinor],
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'CR', input.split.settledMinor],
      ),
    };
  },

  /** S26 — freeze a disputed amount, less its proportional fee. */
  disputeFreeze(input: { disputeId: string; merchantId: string; asset: string; split: BucketSplit }): LedgerEntryInput {
    const total = splitTotal(input.split);
    positive('merchant dispute freeze', total);
    return {
      type: 'merchant_dispute_freeze',
      idempotencyKey: merchantIdem.disputeFreeze(input.disputeId),
      metadata: { disputeId: input.disputeId, merchantId: input.merchantId, frozenMinor: total.toString() },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'RESERVE'), 'DR', input.split.reserveMinor],
        [coa.merchant(input.merchantId, input.asset, 'PENDING_SETTLEMENT'), 'DR', input.split.pendingMinor],
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'DR', input.split.settledMinor],
        [coa.merchant(input.merchantId, input.asset, 'DISPUTED'), 'CR', total],
      ),
    };
  },

  /** S27 — the merchant won: the exact inverse of S26, bucket by bucket. */
  disputeRelease(input: { disputeId: string; merchantId: string; asset: string; split: BucketSplit }): LedgerEntryInput {
    const total = splitTotal(input.split);
    positive('merchant dispute release', total);
    return {
      type: 'merchant_dispute_release',
      idempotencyKey: merchantIdem.disputeRelease(input.disputeId),
      metadata: { disputeId: input.disputeId, merchantId: input.merchantId, releasedMinor: total.toString() },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'DISPUTED'), 'DR', total],
        [coa.merchant(input.merchantId, input.asset, 'RESERVE'), 'CR', input.split.reserveMinor],
        [coa.merchant(input.merchantId, input.asset, 'PENDING_SETTLEMENT'), 'CR', input.split.pendingMinor],
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'CR', input.split.settledMinor],
      ),
    };
  },

  /**
   * S28 (first entry) — the merchant lost: the customer is repaid in full, from
   * the frozen money, the proportional fee, and — if the freeze fell short —
   * the platform's losses account.
   */
  disputeLoss(input: {
    disputeId: string;
    merchantId: string;
    asset: string;
    frozenMinor: bigint;
    feeBackMinor: bigint;
    shortfallMinor: bigint;
    to: CustomerSide;
  }): LedgerEntryInput {
    const total = input.frozenMinor + input.feeBackMinor + input.shortfallMinor;
    positive('merchant dispute loss', total);
    return {
      type: 'merchant_dispute_loss',
      idempotencyKey: merchantIdem.disputeLoss(input.disputeId),
      metadata: {
        disputeId: input.disputeId,
        merchantId: input.merchantId,
        repaidMinor: total.toString(),
        shortfallMinor: input.shortfallMinor.toString(),
      },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'DISPUTED'), 'DR', input.frozenMinor],
        [coa.fees(FEE_DOMAIN, input.asset), 'DR', input.feeBackMinor],
        [coa.losses('DISPUTES', input.asset), 'DR', input.shortfallMinor],
        [customerAccount(input.to, input.asset), 'CR', total],
      ),
    };
  },

  /** S28 (second entry) — the 15.00 dispute fee, from what the merchant has available. */
  disputeFee(input: { disputeId: string; merchantId: string; asset: string; amountMinor: bigint }): LedgerEntryInput {
    positive('merchant dispute fee', input.amountMinor);
    return {
      type: 'merchant_dispute_fee',
      idempotencyKey: merchantIdem.disputeFee(input.disputeId),
      metadata: { disputeId: input.disputeId, merchantId: input.merchantId, amountMinor: input.amountMinor.toString() },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'DR', input.amountMinor],
        [coa.fees(FEE_DOMAIN, input.asset), 'CR', input.amountMinor],
      ),
    };
  },

  /** S29 — withdraw available money to the owner's FinFusion wallet. */
  withdraw(input: {
    withdrawalId: string;
    merchantId: string;
    ownerUserId: string;
    asset: string;
    amountMinor: bigint;
  }): LedgerEntryInput {
    positive('merchant withdrawal', input.amountMinor);
    return {
      type: 'merchant_withdrawal',
      idempotencyKey: merchantIdem.withdraw(input.withdrawalId),
      metadata: {
        withdrawalId: input.withdrawalId,
        merchantId: input.merchantId,
        ownerUserId: input.ownerUserId,
        amountMinor: input.amountMinor.toString(),
      },
      postings: legs(
        [coa.merchant(input.merchantId, input.asset, 'SETTLED'), 'DR', input.amountMinor],
        [coa.user(input.ownerUserId, input.asset, 'AVAILABLE'), 'CR', input.amountMinor],
      ),
    };
  },
};
