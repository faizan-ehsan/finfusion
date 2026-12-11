import { z } from 'zod';
import { Topics } from './topics.js';
import { eventEnvelopeSchema } from './envelope.js';

/**
 * Published payload contracts, one per topic (doc 14 §4 "contract tests on
 * events"; doc 13 §1 versioning rules).
 *
 * These schemas ARE the contract consumers code against. They live here rather
 * than inside a producing service so that a consumer can validate without
 * depending on the producer — and so a producer change that would break a
 * consumer fails a test in this package instead of at runtime in another.
 *
 * Compatibility, mirroring the catalogue's BACKWARD mode:
 *  - adding an OPTIONAL field is allowed, no version bump;
 *  - removing/renaming a field or tightening a type is BREAKING — bump
 *    `version` and add a parallel topic. Never edit a schema in place.
 *  - payloads are `.passthrough()` so an added field doesn't fail; the schema
 *    guards the fields consumers actually rely on.
 */

/** Money crosses the wire as a decimal string — never a JS number (ADR-006). */
export const decimalString = z.string().regex(/^\d+(\.\d+)?$/, 'must be a decimal string');
const isoDate = z.string().datetime({ offset: true });
const assetCode = z.string().min(2).max(6);

// --- M02: Money Core --------------------------------------------------------

const ledgerEntryPosted = z
  .object({
    entryId: z.string().uuid(),
    type: z.string().min(1),
    userIds: z.array(z.string()),
    assets: z.array(assetCode),
  })
  .passthrough();

const ledgerInvariantBreached = z
  .object({ checkedAt: isoDate, drift: z.array(z.unknown()) })
  .passthrough();

const walletLifecycle = z
  .object({ userId: z.string().min(1), asset: assetCode })
  .passthrough();

const walletDemoFunded = z
  .object({
    userId: z.string().min(1),
    funded: z.array(z.object({ asset: assetCode, amount: decimalString }).passthrough()),
  })
  .passthrough();

const fxQuoteIssued = z
  .object({
    quoteId: z.string().uuid(),
    userId: z.string().min(1),
    pair: z.string().includes('/'),
    rate: decimalString,
    spreadBps: z.number().int().nonnegative(),
    expiresAt: isoDate,
  })
  .passthrough();

const fxConverted = z
  .object({
    /** Distinguishes an automatic conversion from a user-initiated one. */
    auto: z.boolean(),
    quoteId: z.string().uuid(),
    userId: z.string().min(1),
    pair: z.string().includes('/'),
    fromAsset: assetCode,
    toAsset: assetCode,
    fromAmount: decimalString,
    toAmount: decimalString,
    rate: decimalString,
  })
  .passthrough();

const fxAlertTriggered = z
  .object({
    alertId: z.string().uuid(),
    userId: z.string().min(1),
    pair: z.string().includes('/'),
    rate: decimalString,
    threshold: decimalString,
    direction: z.enum(['above', 'below']),
  })
  .passthrough();

// --- M03: Payments I --------------------------------------------------------

/** How the sender identified the recipient. Drives fraud features later (M12). */
export const recipientChannel = z.enum(['tag', 'email', 'phone', 'qr', 'link', 'contact']);

const payP2pSent = z
  .object({
    paymentId: z.string().uuid(),
    fromUserId: z.string().min(1),
    toUserId: z.string().min(1),
    asset: assetCode,
    /** Amount the recipient receives, net of fee. */
    amount: decimalString,
    fee: decimalString,
    channel: recipientChannel,
    entryId: z.string().uuid(),
  })
  .passthrough();

const payRequestCreated = z
  .object({
    requestId: z.string().uuid(),
    fromUserId: z.string().min(1),
    /** Empty for an open request (anyone with the link may settle it). */
    toUserIds: z.array(z.string()),
    asset: assetCode,
    amount: decimalString,
    /** Present when the request is one leg of a split bill. */
    splitId: z.string().uuid().optional(),
  })
  .passthrough();

const payRequestReminded = z
  .object({
    requestId: z.string().uuid(),
    /** The specific share being chased, not the whole request. */
    itemId: z.string().uuid(),
    payeeUserId: z.string().min(1),
    /** Denormalised so the notification does not need a second lookup. */
    requesterName: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
  })
  .passthrough();

const payLinkPaid = z
  .object({
    linkId: z.string().uuid(),
    /**
     * The `link_payments` row, as distinct from the link itself.
     *
     * A reusable link is paid many times, so `linkId` identifies the *offer*
     * and this identifies the individual payment. Consumers that need to point
     * at one payment — the receipt worker, the activity feed — cannot do it
     * from `linkId` alone.
     */
    linkPaymentId: z.string().uuid(),
    payeeUserId: z.string().min(1),
    /** Absent when paid by an unauthenticated guest. */
    payerUserId: z.string().nullable(),
    guest: z.boolean(),
    asset: assetCode,
    amount: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

const payScheduledExecuted = z
  .object({
    scheduleId: z.string().uuid(),
    userId: z.string().min(1),
    paymentId: z.string().uuid(),
    asset: assetCode,
    amount: decimalString,
    /** Occurrence key — the same value must never execute twice. */
    occurrence: z.string().min(1),
    nextRunAt: isoDate.nullable(),
    /**
     * The user's own label for the schedule, when they gave it one.
     *
     * Carried on the event rather than looked up by the consumer: "Rent went
     * out" is the notification, and a consumer that has to query the payments
     * service to write it would couple the two services for one string.
     */
    name: z.string().nullable(),
  })
  .passthrough();

const payScheduledFailed = z
  .object({
    scheduleId: z.string().uuid(),
    userId: z.string().min(1),
    /** The occurrence that could not be paid, after all its retries. */
    occurrence: z.string().min(1),
    reason: z.string().min(1),
    /** True when this failure took the schedule out of service. */
    paused: z.boolean(),
    name: z.string().nullable(),
  })
  .passthrough();

/** Wire lifecycle. `settled` and `returned` are terminal. */
export const bankTransferStatus = z.enum([
  'initiated',
  'processing',
  'settled',
  'returned',
  'failed',
]);

const transferBankInitiated = z
  .object({
    transferId: z.string().uuid(),
    userId: z.string().min(1),
    rail: z.enum(['instant', 'wire']),
    asset: assetCode,
    amount: decimalString,
    fee: decimalString,
    beneficiaryIban: z.string().min(8),
    beneficiaryTitle: z.string().min(1),
    estimatedSettlementAt: isoDate.nullable(),
  })
  .passthrough();

const transferBankStatusChanged = z
  .object({
    transferId: z.string().uuid(),
    userId: z.string().min(1),
    from: bankTransferStatus,
    to: bankTransferStatus,
    /** Set when `to` is `returned` or `failed`. */
    reason: z.string().nullable(),
  })
  .passthrough();

// --- M04: Payments II -------------------------------------------------------

/**
 * The biller categories the simulator covers, per M04 §Outputs.
 *
 * An enum rather than a free string because the category drives the directory's
 * grid, the analytics categoriser, and which reference-number format the
 * simulator validates. A typo'd category would silently produce a biller nobody
 * can find.
 */
export const billerCategory = z.enum([
  'electricity',
  'gas',
  'water',
  'telecom',
  'internet',
  'tv',
  'education',
  'government',
  'insurance',
]);

const billFetched = z
  .object({
    billId: z.string().uuid(),
    userId: z.string().min(1),
    billerId: z.string().min(1),
    category: billerCategory,
    /**
     * The consumer number as typed. Not the bill id — support cases arrive
     * quoting this, and it is what a user can read off a paper bill.
     */
    reference: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    /** Late-payment surcharge already included in `amount` when past due. */
    surcharge: decimalString,
    dueDate: isoDate,
    /** True when the biller reports it already settled elsewhere. */
    alreadyPaid: z.boolean(),
  })
  .passthrough();

const billPaid = z
  .object({
    billId: z.string().uuid(),
    userId: z.string().min(1),
    billerId: z.string().min(1),
    category: billerCategory,
    reference: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    fee: decimalString,
    entryId: z.string().uuid(),
    /** Set when an auto-pay rule paid this rather than a person. */
    autopayRuleId: z.string().uuid().nullable(),
  })
  .passthrough();

const billDueReminder = z
  .object({
    userId: z.string().min(1),
    billerId: z.string().min(1),
    billerName: z.string().min(1),
    category: billerCategory,
    reference: z.string().min(1),
    period: z.string().min(1),
    asset: assetCode,
    /** Bill plus surcharge, as everywhere else in this namespace. */
    amount: decimalString,
    dueDate: isoDate,
    /**
     * Days until it is due. Negative when it is already late.
     *
     * Sent as a number rather than left for the consumer to compute from
     * `dueDate`, because the answer depends on the *user's* timezone and the
     * producer is the only party that knows which day boundary it used. Two
     * consumers deriving it independently would disagree by one day for
     * everybody near midnight.
     */
    daysUntilDue: z.number().int(),
  })
  .passthrough();

/** Why a rule declined to pay. Closed, because each drives different advice. */
export const autopayFailureReason = z.enum([
  /** The bill was larger than the rule's cap. The user must pay it themselves. */
  'over_cap',
  /** Not enough money. Topping up and waiting for the retry is the fix. */
  'insufficient_funds',
  /** The biller was unreachable, or refused. Usually transient. */
  'biller_error',
  /**
   * A tier or velocity limit refused it. Distinct from `over_cap` because the
   * advice differs: the user's own ceiling is something they can raise here,
   * whereas a tier limit means completing verification.
   */
  'limit_exceeded',
  /** Attempts for this period are exhausted. */
  'attempts_exhausted',
]);

const billAutopayFailed = z
  .object({
    ruleId: z.string().uuid(),
    userId: z.string().min(1),
    billerId: z.string().min(1),
    billerName: z.string().min(1),
    reference: z.string().min(1),
    period: z.string().min(1),
    reason: autopayFailureReason,
    /**
     * Null when there was no bill to speak of — a biller outage leaves nothing
     * to name an amount on, and a zero here would read as a free bill.
     */
    asset: assetCode.nullable(),
    amount: decimalString.nullable(),
    /** The cap that was in force, so the message can say what to change. */
    cap: decimalString,
    /**
     * True when this failure paused the rule. The single most important field
     * in the payload: "it did not pay this month" and "it will not pay again
     * until you act" are different situations and the user must be able to tell
     * them apart.
     */
    paused: z.boolean(),
  })
  .passthrough();

const topupCompleted = z
  .object({
    topupId: z.string().uuid(),
    userId: z.string().min(1),
    operator: z.string().min(1),
    /** E.164. The recipient may not be the payer — top-ups are often gifts. */
    msisdn: z.string().min(5),
    asset: assetCode,
    amount: decimalString,
    fee: decimalString,
    /** Null for a plain balance top-up; set when a bundle was bought. */
    bundleId: z.string().nullable(),
    international: z.boolean(),
    entryId: z.string().uuid(),
  })
  .passthrough();

const topupDonationMade = z
  .object({
    donationId: z.string().uuid(),
    userId: z.string().min(1),
    causeId: z.string().min(1),
    /**
     * Denormalised so a consumer need not resolve the catalogue to write a
     * sentence. Same reason `pay.request.reminded` carries `requesterName` and
     * `bill.due_reminder` carries `billerName` — and it was added after the
     * live walk produced the notification "your donation to clean-water", which
     * is the id, not a name anybody would recognise.
     */
    causeName: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    /** Donations are commonly given anonymously; the receipt still names them. */
    anonymous: z.boolean(),
    recurring: z.boolean(),
    entryId: z.string().uuid(),
  })
  .passthrough();

const topupVoucherIssued = z
  .object({
    voucherId: z.string().uuid(),
    userId: z.string().min(1),
    /** `purchase` moves money out; `redeem` moves it in. */
    action: z.enum(['purchase', 'redeem']),
    asset: assetCode,
    amount: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

/** Delivery rails a corridor can offer, per M04 §Outputs. */
export const remittanceDelivery = z.enum(['wallet', 'bank', 'cash_pickup']);

/**
 * Remittance lifecycle. `delivered`, `refunded` and `failed` are terminal.
 *
 * `compliance_hold` is a real state rather than a flavour of `processing`: a
 * transfer stopped for review needs to be visibly stopped, both to the user
 * waiting on it and to the operator who must act. Folding it into `processing`
 * would hide the one state that needs a human.
 */
export const remittanceStatus = z.enum([
  'quoted',
  'funded',
  'compliance_hold',
  'processing',
  'delivered',
  'refunded',
  'failed',
]);

const remittanceQuoted = z
  .object({
    quoteId: z.string().uuid(),
    userId: z.string().min(1),
    corridor: z.string().min(3),
    sendAsset: assetCode,
    receiveAsset: assetCode,
    sendAmount: decimalString,
    /** What lands with the recipient, after fee and FX. */
    receiveAmount: decimalString,
    fee: decimalString,
    /** Quoted rate as a decimal string — never a float. See ADR-006. */
    rate: decimalString,
    delivery: remittanceDelivery,
    estimatedMinutes: z.number().int().nonnegative(),
    expiresAt: isoDate,
  })
  .passthrough();

const remittanceStatusChanged = z
  .object({
    remittanceId: z.string().uuid(),
    userId: z.string().min(1),
    corridor: z.string().min(3),
    from: remittanceStatus,
    to: remittanceStatus,
    /** Set when `to` is `failed`, `refunded` or `compliance_hold`. */
    reason: z.string().nullable(),
  })
  .passthrough();

const payoutBatchCreated = z
  .object({
    batchId: z.string().uuid(),
    userId: z.string().min(1),
    /** Rows accepted after validation, not rows uploaded. Capped at 10k. */
    itemCount: z.number().int().positive().max(10_000),
    asset: assetCode,
    totalAmount: decimalString,
    source: z.enum(['csv', 'api']),
  })
  .passthrough();

const payoutItemCompleted = z
  .object({
    batchId: z.string().uuid(),
    itemId: z.string().uuid(),
    userId: z.string().min(1),
    /** Row number as uploaded, so a failure maps back to the user's own file. */
    rowNumber: z.number().int().positive(),
    status: z.enum(['paid', 'failed', 'skipped']),
    asset: assetCode,
    amount: decimalString,
    /** Null when `status` is `paid`. */
    error: z.string().nullable(),
    /** Null when the item never posted — a failure moves no money. */
    entryId: z.string().uuid().nullable(),
  })
  .passthrough();

const payoutBatchCompleted = z
  .object({
    batchId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    itemCount: z.number().int().nonnegative(),
    paidCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    /** What actually left, which is not the same as what was requested. */
    paidAmount: decimalString,
    requestedAmount: decimalString,
  })
  .passthrough();

// --- M05: Cards -------------------------------------------------------------

/**
 * Every amount below is a **decimal string in major units**, like every other
 * amount in this file.
 *
 * Worth restating here because M04 shipped `payout.item.completed` carrying
 * minor units, and no schema caught it: `decimalString` matches "4250" just as
 * happily as "42.50". The contract cannot tell them apart, so the producer must
 * be right and the integration tests assert the value, not just the shape.
 */

const cardLast4 = z.string().regex(/^[0-9]{4}$/);
const cardMcc = z.string().regex(/^[0-9]{4}$/);

const cardCreated = z
  .object({
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    type: z.enum(['virtual', 'disposable', 'physical']),
    scheme: z.enum(['visa', 'mastercard']),
    asset: assetCode,
    last4: cardLast4,
    /** Present only when the card is locked to one merchant. */
    merchantLock: z.string().nullable().optional(),
  })
  .passthrough();

/** What the merchant and the network asked for, before any decision. */
const cardAuthRequested = z
  .object({
    authorizationId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    merchantName: z.string().min(1),
    merchantCountry: z.string().length(2),
    mcc: cardMcc,
    channel: z.enum(['online', 'pos', 'atm', 'contactless']),
  })
  .passthrough();

/**
 * Approved, and the money is held.
 *
 * `holdEntryId` is required rather than nullable, which is the contract stating
 * the same thing `auth_hold_matches_status` states in the database: an approved
 * authorization without a hold is the one state reconciliation must never see.
 */
const cardAuthApproved = z
  .object({
    authorizationId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    merchantName: z.string().min(1),
    mcc: cardMcc,
    channel: z.enum(['online', 'pos', 'atm', 'contactless']),
    holdEntryId: z.string().uuid(),
    /** True when the approval required a passed 3DS challenge. */
    threeDs: z.boolean(),
  })
  .passthrough();

/** Declined, and nothing was held. The reason is required, never a bare code. */
const cardAuthDeclined = z
  .object({
    authorizationId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    merchantName: z.string().min(1),
    mcc: cardMcc,
    channel: z.enum(['online', 'pos', 'atm', 'contactless']),
    declineCode: z.string().min(1),
    declineReason: z.string().min(1),
  })
  .passthrough();

const cardCaptured = z
  .object({
    captureId: z.string().uuid(),
    authorizationId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    /** What remains authorized but uncaptured — non-zero on a partial capture. */
    remainingAuthorized: decimalString,
    entryId: z.string().uuid(),
    /**
     * Optional additions (M06 — no version bump, per the rules at the top):
     * enough for the activity feed to name the purchase without a lookup.
     */
    merchantName: z.string().min(1).optional(),
    cardLast4: cardLast4.optional(),
  })
  .passthrough();

const cardRefunded = z
  .object({
    refundId: z.string().uuid(),
    captureId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    reason: z.string().nullable(),
    entryId: z.string().uuid(),
    merchantName: z.string().min(1).optional(),
    cardLast4: cardLast4.optional(),
  })
  .passthrough();

const cardChargebackOpened = z
  .object({
    chargebackId: z.string().uuid(),
    captureId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    reasonCode: z.string().min(1),
    reason: z.string().min(1),
    entryId: z.string().uuid(),
    merchantName: z.string().min(1).optional(),
    cardLast4: cardLast4.optional(),
    /** The network merchant id it was made at — `ffm-<uuid>` for a FinFusion merchant (P6.8). */
    networkMerchantId: z.string().min(1).optional(),
    /** `cardholder` disputed it at the issuer; `acquirer` returned a dispute the merchant lost (P6.8). */
    initiatedBy: z.enum(['cardholder', 'acquirer']).optional(),
  })
  .passthrough();

/**
 * S30 — a chargeback reversed because the merchant won the dispute behind it.
 * `collected` came back from the cardholder's wallet; `uncollected` is what they
 * had already spent, borne by the issuer's losses. Together they are the
 * chargeback's amount.
 */
const cardChargebackReversed = z
  .object({
    chargebackId: z.string().uuid(),
    captureId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    collected: decimalString,
    uncollected: decimalString,
    entryId: z.string().uuid(),
    merchantName: z.string().min(1).optional(),
    cardLast4: cardLast4.optional(),
  })
  .passthrough()
  .superRefine((r, ctx) => {
    const amount = toScaled(r.amount);
    const collected = toScaled(r.collected);
    const uncollected = toScaled(r.uncollected);
    if (amount === null || collected === null || uncollected === null) return;
    if (collected + uncollected !== amount) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amount'], message: 'collected + uncollected must equal amount' });
    }
  });

const cardFrozen = z
  .object({
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    /** True when frozen, false when unfrozen — one topic, both directions. */
    frozen: z.boolean(),
  })
  .passthrough();

const cardOrderStatusChanged = z
  .object({
    orderId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    status: z.enum(['ordered', 'printed', 'shipped', 'delivered', 'cancelled']),
    trackingRef: z.string().min(1),
  })
  .passthrough();

/** A challenge is waiting. No code in it: the code is a credential. */
const cardThreeDsChallenged = z
  .object({
    challengeId: z.string().uuid(),
    authorizationId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    merchantName: z.string().min(1),
    expiresAt: z.string().datetime(),
  })
  .passthrough();

/** A card was added to a device wallet. The device PAN's last four, never the card's. */
const cardWalletProvisioned = z
  .object({
    tokenId: z.string().uuid(),
    cardId: z.string().uuid(),
    userId: z.string().min(1),
    wallet: z.enum(['apple_pay', 'google_pay']),
    walletName: z.string().min(1),
    deviceName: z.string().min(1),
    dpanLast4: z.string().regex(/^[0-9]{4}$/),
    cardLast4: z.string().regex(/^[0-9]{4}$/),
  })
  .passthrough();

const savingsMatured = z
  .object({
    pocketId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    principal: decimalString,
    /** Total credited over the term. Zero is legitimate on a very short one. */
    profit: decimalString,
  })
  .passthrough();

const savingsAccrued = z
  .object({
    pocketId: z.string().uuid(),
    userId: z.string().min(1),
    asset: assetCode,
    /** Profit credited this run. Simulated — see the term-deposit accrual job. */
    amount: decimalString,
    /**
     * Why money entered the pocket. `round_up` and `auto_save` are deposits the
     * user configured; `profit` is accrual on a term deposit. They are one topic
     * because a consumer showing "your pocket grew" cares about all three, and
     * one that only cares about profit can filter.
     */
    source: z.enum(['profit', 'round_up', 'auto_save', 'manual']),
    balanceAfter: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

// --- M06: Merchant suite ----------------------------------------------------

/**
 * Amounts are decimal strings in major units, as everywhere above. Bus events
 * are **live mode only** — see the note on `Topics.merchant`.
 *
 * Two contracts below also check that their numbers add up. `decimalString`
 * cannot tell "88.50" from "8850" (the M04 lesson restated at the top of M05),
 * but it can tell that a payment's fee, reserve and net do not make its amount,
 * and a statement built from a payload that does not add up is wrong in a way
 * no reader can trace.
 */

/** Scale every decimal to 8 places — enough for any asset this platform lists. */
const ARITH_SCALE = 8;
function toScaled(d: unknown): bigint | null {
  if (typeof d !== 'string' || !/^\d+(\.\d+)?$/.test(d)) return null;
  const [int, frac = ''] = d.split('.');
  if (frac.length > ARITH_SCALE) return null;
  return BigInt(`${int}${frac.padEnd(ARITH_SCALE, '0')}`);
}

/** How the customer paid. A FinFusion wallet balance, or a FinFusion card with 3DS. */
export const merchantPaymentMethod = z.enum(['wallet', 'card']);

/** Which merchant surface took the payment. Drives the portal's channel breakdown. */
export const merchantPaymentSource = z.enum([
  'checkout',
  'api',
  'link',
  'button',
  'pos',
  'invoice',
  'subscription',
]);

/**
 * The dispute workflow P06 §Outputs specifies: open → evidence → review →
 * resolved. `won`, `lost` and `withdrawn` are the resolved states, named from
 * the **merchant's** side because the merchant is the party whose money moves.
 */
export const disputeState = z.enum(['open', 'evidence', 'review', 'won', 'lost', 'withdrawn']);
export const disputeOutcome = z.enum(['won', 'lost', 'withdrawn']);

const merchantOnboarded = z
  .object({
    merchantId: z.string().uuid(),
    ownerUserId: z.string().min(1),
    businessName: z.string().min(1),
    country: z.string().length(2),
    /** The identity-kyc business case whose approval this is. */
    kybCaseId: z.string().uuid(),
  })
  .passthrough();

const merchantKybActionRequired = z
  .object({
    merchantId: z.string().uuid(),
    ownerUserId: z.string().min(1),
    businessName: z.string().min(1),
    kybCaseId: z.string().uuid(),
    /** `more_info`: fix and resubmit the same case. `rejected`: start a new one. */
    status: z.enum(['more_info', 'rejected']),
    /** Required: a decision without a reason is a support ticket. */
    reason: z.string().min(1),
  })
  .passthrough();

const merchantPaymentSucceeded = z
  .object({
    paymentId: z.string().uuid(),
    merchantId: z.string().uuid(),
    /** Denormalised for the customer's notification and activity line. */
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    /** Always a FinFusion user: both methods are FinFusion products. */
    customerUserId: z.string().min(1),
    method: merchantPaymentMethod,
    source: merchantPaymentSource,
    asset: assetCode,
    /** What the customer paid. */
    amount: decimalString,
    fee: decimalString,
    /** Held for 90 (sandbox) days, ADR-014. */
    reserve: decimalString,
    /** What will settle at T+2. `amount = fee + reserve + net`. */
    net: decimalString,
    /** The S21 or S22 entry. Required: a live payment always posts. */
    entryId: z.string().uuid(),
    /** Set for a checkout-session payment; null for a direct charge. */
    checkoutSessionId: z.string().uuid().nullable(),
    /** The merchant's own order reference, if they sent one. */
    orderReference: z.string().nullable(),
  })
  .passthrough()
  .superRefine((p, ctx) => {
    const amount = toScaled(p.amount);
    const fee = toScaled(p.fee);
    const reserve = toScaled(p.reserve);
    const net = toScaled(p.net);
    if (amount === null || fee === null || reserve === null || net === null) return;
    if (fee + reserve + net !== amount) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['net'], message: 'amount must equal fee + reserve + net' });
    }
  });

const merchantPaymentRefunded = z
  .object({
    refundId: z.string().uuid(),
    paymentId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    customerUserId: z.string().min(1),
    method: merchantPaymentMethod,
    asset: assetCode,
    /** What goes back to the customer. */
    amount: decimalString,
    /** The proportional share of the fee returned with it (ADR-014 §2). */
    feeReturned: decimalString,
    /** True when this refund brings the payment's refunded total to its amount. */
    full: z.boolean(),
    reason: z.string().nullable(),
    entryId: z.string().uuid(),
  })
  .passthrough();

const merchantWithdrawalCompleted = z
  .object({
    withdrawalId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

const merchantMemberInvited = z
  .object({
    inviteId: z.string().uuid(),
    merchantId: z.string().uuid(),
    businessName: z.string().min(1),
    /** Who is told — the person invited. */
    inviteeUserId: z.string().min(1),
    invitedByName: z.string().min(1),
    role: z.enum(['admin', 'developer', 'finance', 'support', 'cashier', 'viewer']),
    expiresAt: isoDate,
  })
  .passthrough();

// --- M07: agents and engagement --------------------------------------------

const agentCode = z.string().regex(/^FA[0-9]{6}$/);

const agentStatusChanged = z
  .object({
    agentId: z.string().uuid(),
    agentCode,
    /** Who is told — the agent's owner (or the person invited). */
    ownerUserId: z.string().min(1),
    change: z.enum(['invited', 'approved', 'rejected', 'suspended', 'reinstated']),
    kind: z.enum(['agent', 'super_agent']).nullable(),
    businessName: z.string().nullable(),
    note: z.string().nullable(),
    /** For an invitation: the network's name. */
    superAgentName: z.string().nullable(),
  })
  .passthrough();

const agentFloatTransferred = z
  .object({
    transferId: z.string().uuid(),
    direction: z.enum(['distribute', 'recall']),
    superAgentId: z.string().uuid(),
    superAgentName: z.string().min(1),
    subAgentId: z.string().uuid(),
    /** Who is told — the sub-agent's owner. */
    subAgentOwnerUserId: z.string().min(1),
    asset: z.literal('PKR'),
    amount: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

/**
 * A cash operation at an agent completed (S31/S32). One event per operation,
 * telling both people it touched: the customer (their wallet moved) and the
 * agent's owner (their float and commission moved). Amounts are PKR major
 * units; the fee is zero for a cash-in.
 */
const agentCashCompleted = z
  .object({
    agentTxId: z.string().uuid(),
    agentId: z.string().uuid(),
    agentCode,
    agentName: z.string().min(1),
    /** Who is told — the agent's owner. */
    ownerUserId: z.string().min(1),
    /** Who is told — the customer. */
    customerUserId: z.string().min(1),
    asset: z.literal('PKR'),
    amount: decimalString,
    fee: decimalString,
    /** What the agent earned on it. */
    commission: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

/** An agent settled with the platform (S35): commission, and any float returned, to the owner's wallet. */
const agentSettled = z
  .object({
    settlementId: z.string().uuid(),
    agentId: z.string().uuid(),
    agentCode,
    /** Who is told — the agent's owner. */
    ownerUserId: z.string().min(1),
    asset: z.literal('PKR'),
    commission: decimalString,
    float: decimalString,
    total: decimalString,
    entryId: z.string().uuid(),
  })
  .passthrough();

/** A cashback paid (S36): the person is told what they got back, and on what. */
const cashbackGranted = z
  .object({
    grantId: z.string().uuid(),
    /** Who is told. */
    userId: z.string().min(1),
    campaignCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/),
    campaignName: z.string().min(1),
    asset: z.literal('PKR'),
    amount: decimalString,
    /** What was paid that earned it. */
    basis: decimalString.nullable(),
    entryId: z.string().uuid(),
  })
  .passthrough();

/** A referral paid out (S36 twice): both friends are told. */
const referralCompleted = z
  .object({
    referralId: z.string().uuid(),
    inviterUserId: z.string().min(1),
    inviteeUserId: z.string().min(1),
    asset: z.literal('PKR'),
    inviterAmount: decimalString,
    inviteeAmount: decimalString,
    /** The inviter's grant entry. */
    entryId: z.string().uuid(),
  })
  .passthrough();

/** A nano-loan paid out (S39): the borrower is told what they owe and when. */
const loanDisbursed = z
  .object({
    loanId: z.string().uuid(),
    /** Who is told — the borrower. */
    userId: z.string().min(1),
    asset: z.literal('PKR'),
    principal: decimalString,
    charge: decimalString,
    total: decimalString,
    dueAt: isoDate,
    firstInstallment: decimalString,
    firstDueAt: isoDate,
    entryId: z.string().uuid(),
  })
  .passthrough();

/** A repayment posted (S40 or S42). */
const loanRepaid = z
  .object({
    loanId: z.string().uuid(),
    repaymentId: z.string().uuid(),
    userId: z.string().min(1),
    asset: z.literal('PKR'),
    amount: decimalString,
    remaining: decimalString,
    fullyRepaid: z.boolean(),
    /** Paid after the loan was written off (S42). */
    afterDefault: z.boolean(),
    entryId: z.string().uuid(),
  })
  .passthrough();

/** A loan written off at default (S41): what was written off, and what is still owed. */
const loanDefaulted = z
  .object({
    loanId: z.string().uuid(),
    userId: z.string().min(1),
    asset: z.literal('PKR'),
    writtenOff: decimalString,
    owed: decimalString,
    entryId: z.string().uuid().nullable(),
  })
  .passthrough();

const webhookDelivered = z
  .object({
    deliveryId: z.string().uuid(),
    endpointId: z.string().uuid(),
    merchantId: z.string().uuid(),
    /** The merchant-facing webhook type, e.g. `payment.succeeded`. */
    eventType: z.string().min(1),
    /** The webhook event's id — the merchant's dedupe key. */
    eventId: z.string().min(1),
    attempt: z.number().int().positive(),
    statusCode: z.number().int().min(200).max(299),
    latencyMs: z.number().int().nonnegative(),
    livemode: z.boolean(),
  })
  .passthrough();

const webhookFailed = z
  .object({
    deliveryId: z.string().uuid(),
    endpointId: z.string().uuid(),
    merchantId: z.string().uuid(),
    /** Who is told. A dead-lettered delivery needs a person to replay it. */
    ownerUserId: z.string().min(1),
    eventType: z.string().min(1),
    eventId: z.string().min(1),
    attempts: z.number().int().positive(),
    /** Null when no response ever arrived (timeout, refused, DNS). */
    lastStatusCode: z.number().int().nullable(),
    error: z.string().min(1),
    livemode: z.boolean(),
  })
  .passthrough();

const invoiceSent = z
  .object({
    invoiceId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    /** The human invoice number, e.g. `INV-0042` — what a customer quotes. */
    number: z.string().min(1),
    /** The merchant's customer record. */
    customerId: z.string().uuid(),
    /** Null when the customer is not a FinFusion user (email-only delivery). */
    customerUserId: z.string().nullable(),
    asset: assetCode,
    total: decimalString,
    amountDue: decimalString,
    dueDate: isoDate,
    /** False for the first send, true for every reminder after it. */
    reminder: z.boolean(),
  })
  .passthrough();

const invoicePaid = z
  .object({
    invoiceId: z.string().uuid(),
    merchantId: z.string().uuid(),
    ownerUserId: z.string().min(1),
    number: z.string().min(1),
    paymentId: z.string().uuid(),
    customerId: z.string().uuid(),
    customerUserId: z.string().nullable(),
    asset: assetCode,
    /** This payment. */
    amount: decimalString,
    total: decimalString,
    /** What is still owed after this payment — zero when `status` is `paid`. */
    amountDue: decimalString,
    status: z.enum(['partially_paid', 'paid']),
  })
  .passthrough();

const subscriptionCharged = z
  .object({
    subscriptionId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    customerUserId: z.string().min(1),
    planId: z.string().uuid(),
    planName: z.string().min(1),
    paymentId: z.string().uuid(),
    asset: assetCode,
    amount: decimalString,
    /** 1 for the first paid cycle after any trial. */
    cycle: z.number().int().positive(),
    periodStart: isoDate,
    periodEnd: isoDate,
    /** True when a plan change made this charge a prorated one. */
    prorated: z.boolean(),
  })
  .passthrough();

const subscriptionPaymentFailed = z
  .object({
    subscriptionId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    customerUserId: z.string().min(1),
    planName: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    /** 1-based dunning attempt. */
    attempt: z.number().int().positive(),
    reason: z.string().min(1),
    /**
     * The failure's stable code (`insufficient_funds`, `card_declined`, …),
     * added in P6.11 so the notification can explain it in the customer's
     * language. Optional: an event from before it was added still validates.
     */
    reasonCode: z.string().min(1).optional(),
    /** Null when `canceled` — there is no next try. */
    nextRetryAt: isoDate.nullable(),
    /** True on the attempt that exhausted dunning and ended the subscription. */
    canceled: z.boolean(),
  })
  .passthrough();

const subscriptionTrialEnding = z
  .object({
    subscriptionId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    customerUserId: z.string().min(1),
    planName: z.string().min(1),
    trialEndsAt: isoDate,
    /** What will be charged when it does — the number the customer needs. */
    asset: assetCode,
    amount: decimalString,
  })
  .passthrough();

/**
 * One merchant, one asset, one run. Every figure is traceable to entries:
 *
 *   gross − fees − reserveHeld − adjustments = settled     (S23 amount)
 *   settled − recovered + reserveReleased     = net        (what became available)
 *
 * `adjustments` is what refunds and dispute freezes had already drawn from
 * these payments' pending before they settled (ADR-014 §5).
 */
const settlementCompleted = z
  .object({
    settlementId: z.string().uuid(),
    merchantId: z.string().uuid(),
    ownerUserId: z.string().min(1),
    asset: assetCode,
    paymentCount: z.number().int().nonnegative(),
    gross: decimalString,
    fees: decimalString,
    reserveHeld: decimalString,
    adjustments: decimalString,
    settled: decimalString,
    /** Debt repaid to the platform before anything was paid out (S23). */
    recovered: decimalString,
    /** S24 releases in this run, for payments now past their 90 days. */
    reserveReleased: decimalString,
    net: decimalString,
    /** The sandbox day length in force, so a statement can say what "T+2" meant. */
    daySeconds: z.number().int().positive(),
  })
  .passthrough()
  .superRefine((s, ctx) => {
    const gross = toScaled(s.gross);
    const fees = toScaled(s.fees);
    const held = toScaled(s.reserveHeld);
    const adj = toScaled(s.adjustments);
    const settled = toScaled(s.settled);
    const recovered = toScaled(s.recovered);
    const released = toScaled(s.reserveReleased);
    const net = toScaled(s.net);
    if (
      gross === null || fees === null || held === null || adj === null ||
      settled === null || recovered === null || released === null || net === null
    ) {
      return;
    }
    if (gross - fees - held - adj !== settled) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['settled'], message: 'gross − fees − reserveHeld − adjustments must equal settled' });
    }
    if (settled - recovered + released !== net) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['net'], message: 'settled − recovered + reserveReleased must equal net' });
    }
  });

const disputeOpened = z
  .object({
    disputeId: z.string().uuid(),
    paymentId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    customerUserId: z.string().min(1),
    /** Raised by the customer in-app, or arriving as a card chargeback (M05). */
    source: z.enum(['customer', 'chargeback']),
    reason: z.string().min(1),
    asset: assetCode,
    amount: decimalString,
    /** What the S26 freeze could take. Less than disputed when the merchant fell short. */
    frozen: decimalString,
    evidenceDueAt: isoDate,
  })
  .passthrough();

const disputeUpdated = z
  .object({
    disputeId: z.string().uuid(),
    merchantId: z.string().uuid(),
    ownerUserId: z.string().min(1),
    customerUserId: z.string().min(1),
    /** What happened: the state moved, or a party added a message or evidence. */
    change: z.enum(['state', 'message', 'evidence']),
    actor: z.enum(['merchant', 'customer', 'platform']),
    state: disputeState,
    previousState: disputeState,
    evidenceDueAt: isoDate.nullable(),
  })
  .passthrough();

const disputeResolved = z
  .object({
    disputeId: z.string().uuid(),
    paymentId: z.string().uuid(),
    merchantId: z.string().uuid(),
    merchantName: z.string().min(1),
    ownerUserId: z.string().min(1),
    customerUserId: z.string().min(1),
    /** From the merchant's side, like `disputeState`. */
    outcome: disputeOutcome,
    asset: assetCode,
    amount: decimalString,
    /** Repaid to the customer — the full amount when `lost`, zero otherwise. */
    repaid: decimalString,
    /** The 15.00 dispute fee when `lost`, zero otherwise (ADR-014 §1). */
    disputeFee: decimalString,
    /** Paid from platform losses and now owed by the merchant (ADR-014 §4). */
    shortfall: decimalString,
  })
  .passthrough();

// --- Registry ---------------------------------------------------------------

export const PAYLOAD_CONTRACTS = {
  [Topics.ledger.entryPosted]: ledgerEntryPosted,
  [Topics.ledger.invariantBreached]: ledgerInvariantBreached,
  [Topics.wallet.opened]: walletLifecycle,
  [Topics.wallet.closed]: walletLifecycle,
  [Topics.wallet.demoFunded]: walletDemoFunded,
  [Topics.fx.quoteIssued]: fxQuoteIssued,
  [Topics.fx.converted]: fxConverted,
  [Topics.fx.alertTriggered]: fxAlertTriggered,

  [Topics.pay.p2pSent]: payP2pSent,
  [Topics.pay.requestCreated]: payRequestCreated,
  [Topics.pay.requestReminded]: payRequestReminded,
  [Topics.pay.linkPaid]: payLinkPaid,
  [Topics.pay.scheduledExecuted]: payScheduledExecuted,
  [Topics.pay.scheduledFailed]: payScheduledFailed,
  [Topics.transfer.bankInitiated]: transferBankInitiated,
  [Topics.transfer.bankStatusChanged]: transferBankStatusChanged,

  [Topics.bill.fetched]: billFetched,
  [Topics.bill.paid]: billPaid,
  [Topics.bill.dueReminder]: billDueReminder,
  [Topics.bill.autopayFailed]: billAutopayFailed,
  [Topics.topup.completed]: topupCompleted,
  [Topics.topup.donationMade]: topupDonationMade,
  [Topics.topup.voucherIssued]: topupVoucherIssued,
  [Topics.remittance.quoted]: remittanceQuoted,
  [Topics.remittance.statusChanged]: remittanceStatusChanged,
  [Topics.payout.batchCreated]: payoutBatchCreated,
  [Topics.payout.itemCompleted]: payoutItemCompleted,
  [Topics.payout.batchCompleted]: payoutBatchCompleted,
  [Topics.savings.accrued]: savingsAccrued,
  [Topics.savings.matured]: savingsMatured,
  [Topics.card.created]: cardCreated,
  [Topics.card.authRequested]: cardAuthRequested,
  [Topics.card.authApproved]: cardAuthApproved,
  [Topics.card.authDeclined]: cardAuthDeclined,
  [Topics.card.captured]: cardCaptured,
  [Topics.card.refunded]: cardRefunded,
  [Topics.card.chargebackOpened]: cardChargebackOpened,
  [Topics.card.chargebackReversed]: cardChargebackReversed,
  [Topics.card.frozen]: cardFrozen,
  [Topics.card.orderStatusChanged]: cardOrderStatusChanged,
  [Topics.card.threeDsChallenged]: cardThreeDsChallenged,
  [Topics.card.walletProvisioned]: cardWalletProvisioned,

  [Topics.merchant.onboarded]: merchantOnboarded,
  [Topics.merchant.kybActionRequired]: merchantKybActionRequired,
  [Topics.merchant.paymentSucceeded]: merchantPaymentSucceeded,
  [Topics.merchant.paymentRefunded]: merchantPaymentRefunded,
  [Topics.merchant.withdrawalCompleted]: merchantWithdrawalCompleted,
  [Topics.merchant.memberInvited]: merchantMemberInvited,
  [Topics.webhook.delivered]: webhookDelivered,
  [Topics.webhook.failed]: webhookFailed,
  [Topics.invoice.sent]: invoiceSent,
  [Topics.invoice.paid]: invoicePaid,
  [Topics.subscription.charged]: subscriptionCharged,
  [Topics.subscription.paymentFailed]: subscriptionPaymentFailed,
  [Topics.subscription.trialEnding]: subscriptionTrialEnding,
  [Topics.settlement.completed]: settlementCompleted,
  [Topics.agent.statusChanged]: agentStatusChanged,
  [Topics.agent.floatTransferred]: agentFloatTransferred,
  [Topics.agent.cashInCompleted]: agentCashCompleted,
  [Topics.agent.cashOutCompleted]: agentCashCompleted,
  [Topics.agent.settled]: agentSettled,
  [Topics.cashback.granted]: cashbackGranted,
  [Topics.referral.completed]: referralCompleted,
  [Topics.loan.disbursed]: loanDisbursed,
  [Topics.loan.repaid]: loanRepaid,
  [Topics.loan.defaulted]: loanDefaulted,
  [Topics.dispute.opened]: disputeOpened,
  [Topics.dispute.updated]: disputeUpdated,
  [Topics.dispute.resolved]: disputeResolved,
} as const;

export type ContractedTopic = keyof typeof PAYLOAD_CONTRACTS;

export type ValidationResult =
  | { ok: true }
  | { ok: false; where: 'envelope' | 'topic' | 'payload'; message: string };

/** Validates a whole event — envelope shape, type/topic agreement, and payload. */
export function validateEvent(topic: string, raw: unknown): ValidationResult {
  const env = eventEnvelopeSchema.safeParse(raw);
  if (!env.success) {
    return { ok: false, where: 'envelope', message: env.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  if (env.data.type !== topic) {
    return {
      ok: false,
      where: 'envelope',
      message: `envelope.type "${env.data.type}" does not match topic "${topic}"`,
    };
  }

  const contract = PAYLOAD_CONTRACTS[topic as ContractedTopic];
  if (!contract) return { ok: false, where: 'topic', message: `uncatalogued topic "${topic}"` };

  const payload = contract.safeParse(env.data.payload);
  if (!payload.success) {
    return { ok: false, where: 'payload', message: payload.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  return { ok: true };
}
