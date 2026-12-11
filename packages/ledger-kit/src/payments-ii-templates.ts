import { coa } from './accounts.js';
import type { LedgerEntryInput } from './entry.js';

/**
 * Payments II posting schemes S10–S15 (M04), specified with worked numbers in
 * `docs/posting-schemes.md` §3c and verified against that document by
 * `__tests__/payments-ii-conformance.spec.ts`.
 *
 * The schemes were written in P4.2, before any of these services existed, so
 * this module is implementing a decision rather than recording whatever the
 * services turned out to do. The conformance test is what keeps that true: it
 * reads the document and fails if the code and the prose disagree, so neither
 * can drift without the other being noticed.
 *
 * Three M04 movements deliberately have **no** template here — auto-pay (it is
 * S10, distinguished only by the event's `autopayRuleId`), a payout item (S2 or
 * S6/S7 depending on destination), and a failed payout item (which posts
 * nothing, because a zero-amount entry violates I2). See §3d.
 */

/** Where an external-provider payment settles, and what the fee is called. */
export type ProviderKind = 'bill' | 'topup' | 'donation';

interface ProviderRouting {
  /** `<context>` in `ASSET:SYSTEM:SETTLEMENT:<context>:<asset>`. */
  settlementContext: string;
  /** `<domain>` in `INCOME:SYSTEM:FEES:<domain>:<asset>`, or null for no fee. */
  feeDomain: string | null;
}

/**
 * The only two things that vary between a bill, a top-up and a donation. One
 * scheme with a routing table rather than three near-identical schemes: three
 * implementations would be free to drift, and a reader would have to diff them
 * to discover they were the same movement.
 */
export const PROVIDER_ROUTING: Record<ProviderKind, ProviderRouting> = {
  bill: { settlementContext: 'BILLER', feeDomain: 'BILL' },
  topup: { settlementContext: 'OPERATOR', feeDomain: 'TOPUP' },
  // Donations take no fee. Not a technical decision: charging a platform fee on
  // money a person is giving away is defensible in a spreadsheet and
  // indefensible to the donor. If that changes it changes as product.
  donation: { settlementContext: 'CAUSE', feeDomain: null },
};

/**
 * Stable idempotency keys, all derived from the durable id of the thing being
 * paid rather than from a request. A retry recomputes the same key and the
 * unique index refuses it; nothing depends on a caller remembering to send one.
 */
export const paymentsIiIdem = {
  bill: (billId: string) => `bill:${billId}`,
  topup: (topupId: string) => `topup:${topupId}`,
  donation: (donationId: string) => `donation:${donationId}`,
  voucherPurchase: (voucherId: string) => `voucher:${voucherId}:purchase`,
  voucherRedeem: (voucherId: string) => `voucher:${voucherId}:redeem`,
  savingsDeposit: (movementId: string) => `savings:${movementId}:in`,
  savingsWithdraw: (movementId: string) => `savings:${movementId}:out`,
  /** §3c: bounded by construction, so a timer that fires twice credits once. */
  savingsAccrual: (pocketId: string, periodKey: string) => `accrual:${pocketId}:${periodKey}`,
  remittanceFund: (remittanceId: string) => `remit:${remittanceId}:fund`,
  remittanceOut: (remittanceId: string) => `remit:${remittanceId}:out`,
  remittanceIn: (remittanceId: string) => `remit:${remittanceId}:in`,
};

/** The idempotency key S10 uses for each provider kind. */
export function providerIdem(kind: ProviderKind, id: string): string {
  return kind === 'bill'
    ? paymentsIiIdem.bill(id)
    : kind === 'topup'
      ? paymentsIiIdem.topup(id)
      : paymentsIiIdem.donation(id);
}

export const paymentsIiTemplates = {
  /**
   * S10 — Payment to an external provider (bills, top-ups, donations).
   *
   * `amountMinor` is what the provider receives; `feeMinor` is what the platform
   * keeps. The user is debited the **gross**, as in S6: their balance must cover
   * the bill *and* the fee, or the payment fails before anything posts. Debiting
   * only the amount would let a user with exactly the bill's balance pay it and
   * leave the fee uncollectable.
   */
  providerPayment(
    kind: ProviderKind,
    userId: string,
    asset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    id: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('providerPayment: amount must be positive');
    if (feeMinor < 0n) throw new Error('providerPayment: fee cannot be negative');

    const routing = PROVIDER_ROUTING[kind];
    // Enforced here rather than left to each caller. A fee on a donation has no
    // account to be credited to, and silently dropping it would post an
    // unbalanced entry; refusing makes the product decision unbypassable.
    if (routing.feeDomain === null && feeMinor > 0n) {
      throw new Error(`providerPayment: ${kind} payments take no fee`);
    }

    const gross = amountMinor + feeMinor;
    return {
      type: `${kind}_payment`,
      idempotencyKey: providerIdem(kind, id),
      metadata: {
        kind,
        userId,
        asset,
        referenceId: id,
        amountMinor: amountMinor.toString(),
        feeMinor: feeMinor.toString(),
      },
      postings: [
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR', amountMinor: gross },
        {
          account: coa.settlement(routing.settlementContext, asset),
          direction: 'CR',
          amountMinor,
        },
        ...(feeMinor > 0n && routing.feeDomain
          ? [
              {
                account: coa.fees(routing.feeDomain, asset),
                direction: 'CR' as const,
                amountMinor: feeMinor,
              },
            ]
          : []),
      ],
    };
  },

  /**
   * S11 — Voucher purchased. The platform stops owing the buyer and starts
   * owing whoever ends up holding the voucher, so nothing routes through
   * settlement: no money has left the platform.
   */
  voucherPurchase(
    buyerUserId: string,
    asset: string,
    amountMinor: bigint,
    voucherId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('voucherPurchase: amount must be positive');
    return {
      type: 'voucher_purchase',
      idempotencyKey: paymentsIiIdem.voucherPurchase(voucherId),
      metadata: { buyerUserId, asset, voucherId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.user(buyerUserId, asset, 'AVAILABLE'), direction: 'DR', amountMinor },
        { account: coa.vouchersOutstanding(asset), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S11 — Voucher redeemed, frequently by someone other than the buyer, which
   * is exactly why the liability sits on the system rather than being reserved
   * against the buyer's wallet.
   */
  voucherRedeem(
    redeemerUserId: string,
    asset: string,
    amountMinor: bigint,
    voucherId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('voucherRedeem: amount must be positive');
    return {
      type: 'voucher_redeem',
      idempotencyKey: paymentsIiIdem.voucherRedeem(voucherId),
      metadata: { redeemerUserId, asset, voucherId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.vouchersOutstanding(asset), direction: 'DR', amountMinor },
        { account: coa.user(redeemerUserId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S12 — Money into a savings pocket (manual, round-up or auto-save).
   *
   * No fee in either direction: charging someone to reach their own savings
   * makes the round-up feature quietly lossy, and a round-up that costs more
   * than it saves is worse than no round-up.
   */
  savingsDeposit(
    userId: string,
    asset: string,
    pocketId: string,
    amountMinor: bigint,
    movementId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('savingsDeposit: amount must be positive');
    return {
      type: 'savings_deposit',
      idempotencyKey: paymentsIiIdem.savingsDeposit(movementId),
      metadata: { userId, asset, pocketId, movementId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR', amountMinor },
        { account: coa.savingsPocket(userId, asset, pocketId), direction: 'CR', amountMinor },
      ],
    };
  },

  /** S12 reversed — money back out of a pocket, likewise free. */
  savingsWithdraw(
    userId: string,
    asset: string,
    pocketId: string,
    amountMinor: bigint,
    movementId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('savingsWithdraw: amount must be positive');
    return {
      type: 'savings_withdraw',
      idempotencyKey: paymentsIiIdem.savingsWithdraw(movementId),
      metadata: { userId, asset, pocketId, movementId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.savingsPocket(userId, asset, pocketId), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S13 — Term-deposit profit accrual. The only M04 scheme that creates new
   * money for a user, and therefore the one to be most careful with: the
   * counterpart is an expense, not equity, so a recurring cost cannot hide
   * inside the sandbox grant.
   */
  savingsAccrual(
    userId: string,
    asset: string,
    pocketId: string,
    amountMinor: bigint,
    periodKey: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('savingsAccrual: amount must be positive');
    return {
      type: 'savings_accrual',
      idempotencyKey: paymentsIiIdem.savingsAccrual(pocketId, periodKey),
      metadata: { userId, asset, pocketId, periodKey, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.profitPaid(asset), direction: 'DR', amountMinor },
        { account: coa.savingsPocket(userId, asset, pocketId), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S14 — Remittance funded: reserve the gross in the send currency.
   *
   * The fee is held with the amount, so a remittance that fails returns
   * everything. Reserving only the amount would leave the fee spendable and a
   * refund short by exactly the fee.
   */
  remittanceFund(
    userId: string,
    sendAsset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    remittanceId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('remittanceFund: amount must be positive');
    if (feeMinor < 0n) throw new Error('remittanceFund: fee cannot be negative');
    const gross = amountMinor + feeMinor;
    return {
      type: 'remittance_fund',
      idempotencyKey: paymentsIiIdem.remittanceFund(remittanceId),
      metadata: {
        userId,
        sendAsset,
        remittanceId,
        amountMinor: amountMinor.toString(),
        feeMinor: feeMinor.toString(),
      },
      postings: [
        { account: coa.user(userId, sendAsset, 'AVAILABLE'), direction: 'DR', amountMinor: gross },
        { account: coa.user(userId, sendAsset, 'HELD'), direction: 'CR', amountMinor: gross },
      ],
    };
  },

  /**
   * S15 leg 1 — the send currency leaves. The fee is recognised here, on the
   * send side, so the recipient is never delivered less than they were quoted.
   */
  remittanceDeliverOut(
    userId: string,
    sendAsset: string,
    amountMinor: bigint,
    feeMinor: bigint,
    remittanceId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('remittanceDeliverOut: amount must be positive');
    if (feeMinor < 0n) throw new Error('remittanceDeliverOut: fee cannot be negative');
    const gross = amountMinor + feeMinor;
    return {
      type: 'remittance_deliver_out',
      idempotencyKey: paymentsIiIdem.remittanceOut(remittanceId),
      metadata: {
        userId,
        sendAsset,
        remittanceId,
        amountMinor: amountMinor.toString(),
        feeMinor: feeMinor.toString(),
      },
      postings: [
        { account: coa.user(userId, sendAsset, 'HELD'), direction: 'DR', amountMinor: gross },
        { account: coa.clearing('REMIT', sendAsset), direction: 'CR', amountMinor },
        ...(feeMinor > 0n
          ? [
              {
                account: coa.fees('REMIT', sendAsset),
                direction: 'CR' as const,
                amountMinor: feeMinor,
              },
            ]
          : []),
      ],
    };
  },

  /**
   * S15 leg 2 — the receive currency is owed.
   *
   * A separate entry because I1 is per-asset: neither leg could balance across
   * the pair, the same reason S3 splits an FX conversion.
   *
   * `recipientUserId` is null for the usual case, where the recipient does not
   * hold a FinFusion wallet and the credit is a payable to the delivery
   * partner. When they do hold one, the credit lands in their wallet and no
   * payable is created — the corridor is identical, only the last hop differs.
   */
  remittanceDeliverIn(
    receiveAsset: string,
    receiveMinor: bigint,
    remittanceId: string,
    recipientUserId: string | null = null,
  ): LedgerEntryInput {
    if (receiveMinor <= 0n) throw new Error('remittanceDeliverIn: amount must be positive');
    return {
      type: 'remittance_deliver_in',
      idempotencyKey: paymentsIiIdem.remittanceIn(remittanceId),
      metadata: {
        receiveAsset,
        remittanceId,
        recipientUserId: recipientUserId ?? '',
        amountMinor: receiveMinor.toString(),
      },
      postings: [
        { account: coa.clearing('REMIT', receiveAsset), direction: 'DR', amountMinor: receiveMinor },
        {
          account: recipientUserId
            ? coa.user(recipientUserId, receiveAsset, 'AVAILABLE')
            : coa.remitPayable(receiveAsset),
          direction: 'CR',
          amountMinor: receiveMinor,
        },
      ],
    };
  },
};
