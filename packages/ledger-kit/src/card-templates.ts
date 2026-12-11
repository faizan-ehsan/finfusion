import { coa } from './accounts.js';
import type { LedgerEntryInput } from './entry.js';

/**
 * Card posting schemes S16–S20 (M05), documented with worked numbers in
 * `docs/posting-schemes.md` §3e, which was written in P5.0 before this file
 * existed.
 *
 * **No fee leg anywhere in this file, and that is the design.** A cardholder is
 * not charged to spend: real card economics put the cost on the acquiring side,
 * so a capture credits settlement with the full captured amount and a refund is
 * a clean reversal of it. `INCOME:SYSTEM:FEES:CARD` exists in the chart of
 * accounts for the fees a card genuinely does carry — ATM, cross-border markup,
 * physical issuance — none of which M05 builds. §3e has the full reasoning.
 */

/** Stable keys, derived from the row so a replay can never post twice. */
export const cardIdem = {
  auth: (authorizationId: string) => `card-auth:${authorizationId}`,
  capture: (captureId: string) => `card-capture:${captureId}`,
  void: (authorizationId: string) => `card-void:${authorizationId}`,
  refund: (refundId: string) => `card-refund:${refundId}`,
  chargeback: (chargebackId: string) => `card-chargeback:${chargebackId}`,
  chargebackReversal: (chargebackId: string) => `card-chargeback-reversal:${chargebackId}`,
};

/** The settlement context every card movement clears through. */
const CARD_RAIL = 'CARD';

export const cardTemplates = {
  /**
   * S16 — authorization hold. Moves value between the user's own sub-accounts,
   * so net worth and the global invariant are untouched.
   */
  authorize(
    userId: string,
    asset: string,
    amountMinor: bigint,
    authorizationId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('card authorize: amount must be positive');
    return {
      type: 'card_authorize',
      idempotencyKey: cardIdem.auth(authorizationId),
      metadata: { userId, asset, authorizationId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'HELD'), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S17 — capture. Posts **only the captured slice**, leaving any remainder
   * held so a split shipment can capture again.
   *
   * Collapsing this into "capture and release the rest" is the obvious
   * simplification and it is wrong: it makes the second capture of a split
   * shipment impossible, and the failure shows up weeks later as a declined
   * capture on a real order rather than as a test failure here.
   */
  capture(
    userId: string,
    asset: string,
    amountMinor: bigint,
    captureId: string,
    authorizationId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('card capture: amount must be positive');
    return {
      type: 'card_capture',
      idempotencyKey: cardIdem.capture(captureId),
      metadata: { userId, asset, captureId, authorizationId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.user(userId, asset, 'HELD'), direction: 'DR', amountMinor },
        { account: coa.settlement(CARD_RAIL, asset), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S18 — void or expiry. Returns the un-captured remainder.
   *
   * One scheme for three arrivals at the same state — the merchant voids, the
   * merchant abandons a partial capture, the authorization ages out — because
   * the movement is identical. Which one happened is recorded on the
   * authorization row, where a person looks for it.
   */
  release(
    userId: string,
    asset: string,
    amountMinor: bigint,
    authorizationId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('card release: amount must be positive');
    return {
      type: 'card_void',
      idempotencyKey: cardIdem.void(authorizationId),
      metadata: { userId, asset, authorizationId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.user(userId, asset, 'HELD'), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S19 — refund. Straight to `AVAILABLE`: the authorization is closed, the
   * money genuinely left, and it is genuinely spendable again on arrival.
   */
  refund(
    userId: string,
    asset: string,
    amountMinor: bigint,
    refundId: string,
    captureId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('card refund: amount must be positive');
    return {
      type: 'card_refund',
      idempotencyKey: cardIdem.refund(refundId),
      metadata: { userId, asset, refundId, captureId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.settlement(CARD_RAIL, asset), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S20 — chargeback. Identical postings to a refund, different `type`.
   *
   * Deliberately not "reuses S19". The entry type is what every downstream
   * reader keys on and the two are not interchangeable to any of them: a refund
   * is the merchant agreeing, a chargeback is the cardholder disputing and the
   * network forcing it. M06 attaches merchant liability and a representment
   * window to one and not the other; M13 counts chargeback rate as a risk signal
   * and refund rate as a service signal. Recovering that distinction from
   * metadata later is the kind of thing that turns out to have been lossy.
   */
  chargeback(
    userId: string,
    asset: string,
    amountMinor: bigint,
    chargebackId: string,
    captureId: string,
  ): LedgerEntryInput {
    if (amountMinor <= 0n) throw new Error('card chargeback: amount must be positive');
    return {
      type: 'card_chargeback',
      idempotencyKey: cardIdem.chargeback(chargebackId),
      metadata: { userId, asset, chargebackId, captureId, amountMinor: amountMinor.toString() },
      postings: [
        { account: coa.settlement(CARD_RAIL, asset), direction: 'DR', amountMinor },
        { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'CR', amountMinor },
      ],
    };
  },

  /**
   * S30 — a chargeback reversed: the merchant won a representment (M06), so
   * the money S20 returned to the cardholder goes back to the network.
   *
   * Whatever the cardholder has since spent is taken from
   * `EXPENSE:SYSTEM:LOSSES:CHARGEBACKS` instead: an issuer that loses a
   * representment and cannot collect bears the loss, and the ledger says so
   * rather than taking a user negative (I4).
   */
  chargebackReversal(
    userId: string,
    asset: string,
    collectedMinor: bigint,
    uncollectedMinor: bigint,
    chargebackId: string,
  ): LedgerEntryInput {
    const total = collectedMinor + uncollectedMinor;
    if (collectedMinor < 0n || uncollectedMinor < 0n || total <= 0n) {
      throw new Error('card chargeback reversal: amounts must be non-negative and not both zero');
    }
    const postings = [
      { account: coa.user(userId, asset, 'AVAILABLE'), direction: 'DR' as const, amountMinor: collectedMinor },
      { account: coa.losses('CHARGEBACKS', asset), direction: 'DR' as const, amountMinor: uncollectedMinor },
      { account: coa.settlement(CARD_RAIL, asset), direction: 'CR' as const, amountMinor: total },
    ].filter((p) => p.amountMinor > 0n);
    return {
      type: 'card_chargeback_reversal',
      idempotencyKey: cardIdem.chargebackReversal(chargebackId),
      metadata: {
        userId,
        asset,
        chargebackId,
        collectedMinor: collectedMinor.toString(),
        uncollectedMinor: uncollectedMinor.toString(),
      },
      postings,
    };
  },
};
