import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ALL_TOPICS, Topics } from '../topics.js';
import { buildEvent, eventEnvelopeSchema } from '../envelope.js';
import { PAYLOAD_CONTRACTS, validateEvent } from '../contracts.js';

/**
 * Contract tests for the event backbone (doc 14 §4).
 *
 * These live in the *shared* package, not in a producing service, so a consumer
 * can rely on them without depending on whoever emits the event.
 */
const uuid = () => randomUUID();
const now = () => new Date().toISOString();

/** One valid sample per contracted topic — these double as the documented examples. */
const SAMPLES: Record<string, Record<string, unknown>> = {
  [Topics.ledger.entryPosted]: {
    entryId: uuid(),
    type: 'p2p_transfer',
    userIds: ['u1', 'u2'],
    assets: ['USD'],
  },
  [Topics.ledger.invariantBreached]: { checkedAt: now(), drift: [{ asset: 'USD', delta: '1' }] },
  [Topics.wallet.opened]: { userId: 'u1', asset: 'EUR' },
  [Topics.wallet.closed]: { userId: 'u1', asset: 'EUR' },
  [Topics.wallet.demoFunded]: { userId: 'u1', funded: [{ asset: 'USD', amount: '10000' }] },
  [Topics.fx.quoteIssued]: {
    quoteId: uuid(),
    userId: 'u1',
    pair: 'USD/PKR',
    rate: '277.50',
    spreadBps: 50,
    expiresAt: now(),
  },
  [Topics.fx.converted]: {
    auto: false,
    quoteId: uuid(),
    userId: 'u1',
    pair: 'USD/PKR',
    fromAsset: 'USD',
    toAsset: 'PKR',
    fromAmount: '100.00',
    toAmount: '27612.00',
    rate: '277.50',
  },
  [Topics.fx.alertTriggered]: {
    alertId: uuid(),
    userId: 'u1',
    pair: 'USD/PKR',
    rate: '277.50',
    threshold: '250.00',
    direction: 'above',
  },

  // --- M03 -----------------------------------------------------------------
  [Topics.pay.p2pSent]: {
    paymentId: uuid(),
    fromUserId: 'u1',
    toUserId: 'u2',
    asset: 'USD',
    amount: '25.00',
    fee: '0.00',
    channel: 'tag',
    entryId: uuid(),
  },
  [Topics.pay.requestCreated]: {
    requestId: uuid(),
    fromUserId: 'u1',
    toUserIds: ['u2', 'u3'],
    asset: 'USD',
    amount: '30.00',
  },
  [Topics.pay.scheduledFailed]: {
    scheduleId: uuid(),
    userId: 'u1',
    occurrence: '2026-03-01T09:00:00.000Z',
    reason: 'Insufficient funds',
    paused: true,
    name: 'Rent',
  },
  [Topics.pay.requestReminded]: {
    requestId: uuid(),
    itemId: uuid(),
    payeeUserId: 'u2',
    requesterName: 'Ayesha Khan',
    asset: 'USD',
    amount: '15.00',
  },
  [Topics.pay.linkPaid]: {
    linkId: uuid(),
    linkPaymentId: uuid(),
    payeeUserId: 'u1',
    payerUserId: null,
    guest: true,
    asset: 'USD',
    amount: '12.50',
    entryId: uuid(),
  },
  [Topics.pay.scheduledExecuted]: {
    scheduleId: uuid(),
    userId: 'u1',
    paymentId: uuid(),
    asset: 'USD',
    amount: '50.00',
    occurrence: '2026-08-01',
    nextRunAt: now(),
    name: 'Rent',
  },
  [Topics.transfer.bankInitiated]: {
    transferId: uuid(),
    userId: 'u1',
    rail: 'wire',
    asset: 'USD',
    amount: '500.00',
    fee: '4.50',
    beneficiaryIban: 'PK36SCBL0000001123456702',
    beneficiaryTitle: 'A Rahman',
    estimatedSettlementAt: now(),
  },
  [Topics.transfer.bankStatusChanged]: {
    transferId: uuid(),
    userId: 'u1',
    from: 'processing',
    to: 'settled',
    reason: null,
  },

  // --- M04 ------------------------------------------------------------------
  [Topics.bill.fetched]: {
    billId: uuid(),
    userId: 'u1',
    billerId: 'kelectric',
    category: 'electricity',
    reference: '0400123456789',
    asset: 'USD',
    amount: '42.50',
    surcharge: '0.00',
    dueDate: now(),
    alreadyPaid: false,
  },
  [Topics.bill.paid]: {
    billId: uuid(),
    userId: 'u1',
    billerId: 'kelectric',
    category: 'electricity',
    reference: '0400123456789',
    asset: 'USD',
    amount: '42.50',
    fee: '0.00',
    entryId: uuid(),
    autopayRuleId: null,
  },
  [Topics.bill.dueReminder]: {
    userId: 'u1',
    billerId: 'kelectric',
    billerName: 'K-Electric',
    category: 'electricity',
    reference: '0400123456789',
    period: '2026-08',
    asset: 'USD',
    amount: '42.50',
    dueDate: now(),
    daysUntilDue: 3,
  },
  [Topics.bill.autopayFailed]: {
    ruleId: uuid(),
    userId: 'u1',
    billerId: 'kelectric',
    billerName: 'K-Electric',
    reference: '0400123456789',
    period: '2026-08',
    reason: 'over_cap',
    asset: 'USD',
    amount: '412.50',
    cap: '200.00',
    paused: false,
  },
  [Topics.topup.completed]: {
    topupId: uuid(),
    userId: 'u1',
    operator: 'jazz',
    msisdn: '+923001234567',
    asset: 'USD',
    amount: '5.00',
    fee: '0.00',
    bundleId: null,
    international: false,
    entryId: uuid(),
  },
  [Topics.topup.donationMade]: {
    donationId: uuid(),
    userId: 'u1',
    causeId: 'flood-relief',
    causeName: 'Flood Emergency Relief',
    asset: 'USD',
    amount: '25.00',
    anonymous: true,
    recurring: false,
    entryId: uuid(),
  },
  [Topics.topup.voucherIssued]: {
    voucherId: uuid(),
    userId: 'u1',
    action: 'purchase',
    asset: 'USD',
    amount: '20.00',
    entryId: uuid(),
  },
  [Topics.remittance.quoted]: {
    quoteId: uuid(),
    userId: 'u1',
    corridor: 'GBP-PKR',
    sendAsset: 'GBP',
    receiveAsset: 'PKR',
    sendAmount: '100.00',
    receiveAmount: '35000.00',
    fee: '2.50',
    rate: '350.00',
    delivery: 'bank',
    estimatedMinutes: 30,
    expiresAt: now(),
  },
  [Topics.remittance.statusChanged]: {
    remittanceId: uuid(),
    userId: 'u1',
    corridor: 'GBP-PKR',
    from: 'processing',
    to: 'delivered',
    reason: null,
  },
  [Topics.payout.batchCreated]: {
    batchId: uuid(),
    userId: 'u1',
    itemCount: 250,
    asset: 'USD',
    totalAmount: '12500.00',
    source: 'csv',
  },
  [Topics.payout.itemCompleted]: {
    batchId: uuid(),
    itemId: uuid(),
    userId: 'u1',
    rowNumber: 42,
    status: 'paid',
    asset: 'USD',
    amount: '50.00',
    error: null,
    entryId: uuid(),
  },
  [Topics.payout.batchCompleted]: {
    batchId: uuid(),
    userId: 'u1',
    asset: 'USD',
    itemCount: 250,
    // A partial run, on purpose: the sample that matters is the one where the
    // counts do not agree, because that is the case a consumer gets wrong.
    paidCount: 248,
    failedCount: 2,
    skippedCount: 0,
    paidAmount: '12400.00',
    requestedAmount: '12500.00',
  },
  [Topics.savings.accrued]: {
    pocketId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '0.37',
    source: 'round_up',
    balanceAfter: '124.37',
    entryId: uuid(),
  },
  [Topics.savings.matured]: {
    pocketId: uuid(),
    userId: 'u1',
    asset: 'USD',
    principal: '1000.00',
    profit: '24.60',
  },

  // M05 — cards. Every amount is major units, as everywhere else in this file.
  // The samples use 42.50 rather than a round number on purpose: a scheme that
  // silently sent minor units would produce "4250" here and `decimalString`
  // would accept it, so the value is chosen to be obviously wrong if it ever is.
  [Topics.card.created]: {
    cardId: uuid(),
    userId: 'u1',
    type: 'virtual',
    scheme: 'visa',
    asset: 'USD',
    last4: '4242',
    merchantLock: null,
  },
  [Topics.card.authRequested]: {
    authorizationId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '42.50',
    merchantName: 'Daily Grocer',
    merchantCountry: 'PK',
    mcc: '5411',
    channel: 'pos',
  },
  [Topics.card.authApproved]: {
    authorizationId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '42.50',
    merchantName: 'Daily Grocer',
    mcc: '5411',
    channel: 'pos',
    holdEntryId: uuid(),
    threeDs: false,
  },
  [Topics.card.authDeclined]: {
    authorizationId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '42.50',
    merchantName: 'Central ATM',
    mcc: '6011',
    channel: 'atm',
    declineCode: 'control_blocked',
    declineReason: 'ATM withdrawals are turned off for this card.',
  },
  [Topics.card.captured]: {
    captureId: uuid(),
    authorizationId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '30.00',
    remainingAuthorized: '12.50',
    entryId: uuid(),
  },
  [Topics.card.refunded]: {
    refundId: uuid(),
    captureId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '42.50',
    reason: 'Returned in store',
    entryId: uuid(),
  },
  [Topics.card.chargebackOpened]: {
    chargebackId: uuid(),
    captureId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '42.50',
    reasonCode: '10.4',
    reason: 'Other fraud — card absent environment',
    entryId: uuid(),
  },
  [Topics.card.chargebackReversed]: {
    chargebackId: uuid(),
    captureId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '42.50',
    collected: '40.00',
    uncollected: '2.50',
    entryId: uuid(),
  },
  [Topics.card.frozen]: {
    cardId: uuid(),
    userId: 'u1',
    frozen: true,
  },
  [Topics.card.orderStatusChanged]: {
    orderId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    status: 'shipped',
    trackingRef: 'FF-TRK-8842019',
  },
  // P5.11
  [Topics.card.threeDsChallenged]: {
    challengeId: uuid(),
    authorizationId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    asset: 'USD',
    amount: '80.00',
    merchantName: 'Streamly',
    expiresAt: '2026-09-28T10:05:00.000Z',
  },
  [Topics.card.walletProvisioned]: {
    tokenId: uuid(),
    cardId: uuid(),
    userId: 'u1',
    wallet: 'apple_pay',
    walletName: 'Apple Pay',
    deviceName: 'Ayesha’s iPhone',
    dpanLast4: '7731',
    cardLast4: '4242',
  },

  // M06 — the numbers are the §3f worked examples, so a sample doubles as a
  // statement line someone can check by hand.
  [Topics.merchant.onboarded]: {
    merchantId: uuid(),
    ownerUserId: 'u1',
    businessName: 'Chai & Co.',
    country: 'PK',
    kybCaseId: uuid(),
  },
  [Topics.merchant.kybActionRequired]: {
    merchantId: uuid(),
    ownerUserId: 'u1',
    businessName: 'Chai & Co.',
    kybCaseId: uuid(),
    status: 'more_info',
    reason: 'The incorporation certificate is illegible.',
  },
  [Topics.merchant.paymentSucceeded]: {
    paymentId: uuid(),
    merchantId: uuid(),
    merchantName: 'Chai & Co.',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    method: 'card',
    source: 'checkout',
    asset: 'USD',
    amount: '100.00',
    fee: '3.20',
    reserve: '10.00',
    net: '86.80',
    entryId: uuid(),
    checkoutSessionId: uuid(),
    orderReference: 'ORD-1042',
  },
  [Topics.merchant.paymentRefunded]: {
    refundId: uuid(),
    paymentId: uuid(),
    merchantId: uuid(),
    merchantName: 'Chai & Co.',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    method: 'wallet',
    asset: 'USD',
    amount: '40.00',
    feeReturned: '0.60',
    full: false,
    reason: 'One item out of stock',
    entryId: uuid(),
  },
  [Topics.merchant.withdrawalCompleted]: {
    withdrawalId: uuid(),
    merchantId: uuid(),
    merchantName: 'Chai & Co.',
    ownerUserId: 'u1',
    asset: 'USD',
    amount: '500.00',
    entryId: uuid(),
  },
  [Topics.merchant.memberInvited]: {
    inviteId: uuid(),
    merchantId: uuid(),
    businessName: 'Chai & Co.',
    inviteeUserId: 'u3',
    invitedByName: 'Ayesha Khan',
    role: 'cashier',
    expiresAt: '2026-10-05T00:00:00.000Z',
  },
  [Topics.webhook.delivered]: {
    deliveryId: uuid(),
    endpointId: uuid(),
    merchantId: uuid(),
    eventType: 'payment.succeeded',
    eventId: 'evt_01J9ZK3',
    attempt: 1,
    statusCode: 200,
    latencyMs: 84,
    livemode: true,
  },
  [Topics.webhook.failed]: {
    deliveryId: uuid(),
    endpointId: uuid(),
    merchantId: uuid(),
    ownerUserId: 'u1',
    eventType: 'payment.succeeded',
    eventId: 'evt_01J9ZK3',
    attempts: 8,
    lastStatusCode: 503,
    error: 'Service Unavailable',
    livemode: true,
  },
  [Topics.invoice.sent]: {
    invoiceId: uuid(),
    merchantId: uuid(),
    merchantName: 'Chai & Co.',
    number: 'INV-0042',
    customerId: uuid(),
    customerUserId: 'u2',
    asset: 'USD',
    total: '250.00',
    amountDue: '250.00',
    dueDate: '2026-10-15T00:00:00.000Z',
    reminder: false,
  },
  [Topics.invoice.paid]: {
    invoiceId: uuid(),
    merchantId: uuid(),
    ownerUserId: 'u1',
    number: 'INV-0042',
    paymentId: uuid(),
    customerId: uuid(),
    customerUserId: 'u2',
    asset: 'USD',
    amount: '100.00',
    total: '250.00',
    amountDue: '150.00',
    status: 'partially_paid',
  },
  [Topics.subscription.charged]: {
    subscriptionId: uuid(),
    merchantId: uuid(),
    merchantName: 'Streamly',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    planId: uuid(),
    planName: 'Premium monthly',
    paymentId: uuid(),
    asset: 'USD',
    amount: '9.99',
    cycle: 3,
    periodStart: '2026-09-01T00:00:00.000Z',
    periodEnd: '2026-10-01T00:00:00.000Z',
    prorated: false,
  },
  [Topics.subscription.paymentFailed]: {
    subscriptionId: uuid(),
    merchantId: uuid(),
    merchantName: 'Streamly',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    planName: 'Premium monthly',
    asset: 'USD',
    amount: '9.99',
    attempt: 2,
    reason: 'Insufficient funds',
    nextRetryAt: '2026-10-04T00:00:00.000Z',
    canceled: false,
  },
  [Topics.subscription.trialEnding]: {
    subscriptionId: uuid(),
    merchantId: uuid(),
    merchantName: 'Streamly',
    customerUserId: 'u2',
    planName: 'Premium monthly',
    trialEndsAt: '2026-10-01T00:00:00.000Z',
    asset: 'USD',
    amount: '9.99',
  },
  [Topics.settlement.completed]: {
    // Two §3f payments — 100.00 by wallet, 100.00 by card — one of them 40%
    // refunded before settling, and a 35.00 debt recovered.
    settlementId: uuid(),
    merchantId: uuid(),
    ownerUserId: 'u1',
    asset: 'USD',
    paymentCount: 2,
    gross: '200.00',
    fees: '4.70',
    reserveHeld: '20.00',
    adjustments: '35.40',
    settled: '139.90',
    recovered: '35.00',
    reserveReleased: '0.00',
    net: '104.90',
    daySeconds: 60,
  },
  [Topics.dispute.opened]: {
    disputeId: uuid(),
    paymentId: uuid(),
    merchantId: uuid(),
    merchantName: 'Chai & Co.',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    source: 'customer',
    reason: 'Item not received',
    asset: 'USD',
    amount: '100.00',
    frozen: '98.50',
    evidenceDueAt: '2026-10-05T00:00:00.000Z',
  },
  [Topics.dispute.updated]: {
    disputeId: uuid(),
    merchantId: uuid(),
    ownerUserId: 'u1',
    customerUserId: 'u2',
    change: 'evidence',
    actor: 'merchant',
    state: 'review',
    previousState: 'evidence',
    evidenceDueAt: null,
  },
  [Topics.dispute.resolved]: {
    disputeId: uuid(),
    paymentId: uuid(),
    merchantId: uuid(),
    merchantName: 'Chai & Co.',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    outcome: 'lost',
    asset: 'USD',
    amount: '100.00',
    repaid: '100.00',
    disputeFee: '15.00',
    shortfall: '0.00',
  },
  // --- M07 ---
  [Topics.agent.statusChanged]: {
    agentId: uuid(),
    agentCode: 'FA123456',
    ownerUserId: 'u1',
    change: 'approved',
    kind: 'agent',
    businessName: 'Raza General Store',
    note: null,
    superAgentName: null,
  },
  [Topics.agent.floatTransferred]: {
    transferId: uuid(),
    direction: 'distribute',
    superAgentId: uuid(),
    superAgentName: 'Lahore Cash Network',
    subAgentId: uuid(),
    subAgentOwnerUserId: 'u2',
    asset: 'PKR',
    amount: '20000.00',
    entryId: uuid(),
  },
  [Topics.agent.cashInCompleted]: {
    agentTxId: uuid(),
    agentId: uuid(),
    agentCode: 'FA123456',
    agentName: 'Raza General Store',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    asset: 'PKR',
    amount: '5000.00',
    fee: '0.00',
    commission: '25.00',
    entryId: uuid(),
  },
  [Topics.agent.cashOutCompleted]: {
    agentTxId: uuid(),
    agentId: uuid(),
    agentCode: 'FA123456',
    agentName: 'Raza General Store',
    ownerUserId: 'u1',
    customerUserId: 'u2',
    asset: 'PKR',
    amount: '5000.00',
    fee: '75.00',
    commission: '45.00',
    entryId: uuid(),
  },
  [Topics.agent.settled]: {
    settlementId: uuid(),
    agentId: uuid(),
    agentCode: 'FA123456',
    ownerUserId: 'u1',
    asset: 'PKR',
    commission: '70.00',
    float: '10000.00',
    total: '10070.00',
    entryId: uuid(),
  },
  [Topics.cashback.granted]: {
    grantId: uuid(),
    userId: 'u1',
    campaignCode: 'BILLS10',
    campaignName: '10% back on bills',
    asset: 'PKR',
    amount: '150.00',
    basis: '1500.00',
    entryId: uuid(),
  },
  [Topics.referral.completed]: {
    referralId: uuid(),
    inviterUserId: 'u1',
    inviteeUserId: 'u2',
    asset: 'PKR',
    inviterAmount: '200.00',
    inviteeAmount: '100.00',
    entryId: uuid(),
  },
  [Topics.loan.disbursed]: {
    loanId: uuid(),
    userId: 'u1',
    asset: 'PKR',
    principal: '10000.00',
    charge: '500.00',
    total: '10500.00',
    dueAt: '2026-12-08T10:00:00.000Z',
    firstInstallment: '5250.00',
    firstDueAt: '2026-11-23T10:00:00.000Z',
    entryId: uuid(),
  },
  [Topics.loan.repaid]: {
    loanId: uuid(),
    repaymentId: uuid(),
    userId: 'u1',
    asset: 'PKR',
    amount: '5350.00',
    remaining: '5250.00',
    fullyRepaid: false,
    afterDefault: false,
    entryId: uuid(),
  },
  [Topics.loan.defaulted]: {
    loanId: uuid(),
    userId: 'u1',
    asset: 'PKR',
    writtenOff: '5000.00',
    owed: '5350.00',
    entryId: uuid(),
  },
};

function event(topic: string, payload: Record<string, unknown>) {
  return buildEvent({ type: topic, aggregateId: 'agg-1', traceId: 'trace-1', payload });
}

describe('topic catalogue', () => {
  it('every topic name is lowercase dotted segments', () => {
    // Doc 13 §1 states the convention as `<domain>.<entity>.<event>`, but its
    // own §2 catalogue lists two-segment names (`wallet.opened`, `fx.converted`)
    // alongside three-segment ones (`pay.link.paid`). The catalogue is
    // authoritative for the actual strings, so the rule enforced here is the
    // one the catalogue really follows: 2–3 lowercase segments.
    for (const t of ALL_TOPICS) {
      // Digits are allowed inside a segment (`pay.p2p.sent`).
      expect(t, `"${t}" is not a dotted lowercase topic`).toMatch(
        /^[a-z0-9_]+(\.[a-z0-9_]+){1,2}$/,
      );
    }
  });

  it('topic names are unique across namespaces', () => {
    expect(new Set(ALL_TOPICS).size).toBe(ALL_TOPICS.length);
  });

  it('uses the catalogue names for payments, not the module-doc shorthand', () => {
    // M03 §4 says `payment.sent` / `transfer.status.changed` / `request.created`
    // / `link.paid`. Doc 13 §2 — the binding contract — says otherwise.
    expect(Topics.pay.p2pSent).toBe('pay.p2p.sent');
    expect(Topics.pay.requestCreated).toBe('pay.request.created');
    expect(Topics.pay.linkPaid).toBe('pay.link.paid');
    expect(Topics.transfer.bankStatusChanged).toBe('transfer.bank.status_changed');
  });

  it('uses the catalogue names for M04 too, underscore and all', () => {
    // `phases/P04-payments-ii.md` §Backend writes `remittance.status.changed`
    // with dots. Doc 13 §2 writes `remittance.status_changed`, matching the
    // existing `transfer.bank.status_changed`. Asserted rather than trusted
    // because the two spellings differ by one character and a consumer
    // subscribed to the wrong one is silent, not broken — the worst way for a
    // topic name to be wrong.
    expect(Topics.remittance.statusChanged).toBe('remittance.status_changed');
    expect(Topics.bill.fetched).toBe('bill.fetched');
    expect(Topics.bill.paid).toBe('bill.paid');
    expect(Topics.topup.completed).toBe('topup.completed');
    expect(Topics.remittance.quoted).toBe('remittance.quoted');
    expect(Topics.payout.batchCreated).toBe('payout.batch.created');
    expect(Topics.payout.itemCompleted).toBe('payout.item.completed');
    expect(Topics.savings.accrued).toBe('savings.accrued');
  });

  it('every M04 catalogue topic has a payload contract', () => {
    // The catalogue can list a topic that nothing validates. That gap is
    // invisible until a producer emits a payload no consumer can parse, which
    // is a long way downstream of here.
    const m04 = [
      Topics.bill.fetched,
      Topics.bill.paid,
      Topics.topup.completed,
      Topics.topup.donationMade,
      Topics.topup.voucherIssued,
      Topics.remittance.quoted,
      Topics.remittance.statusChanged,
      Topics.payout.batchCreated,
      Topics.payout.itemCompleted,
      Topics.savings.accrued,
    ];
    for (const topic of m04) {
      expect(Object.keys(PAYLOAD_CONTRACTS)).toContain(topic);
    }
  });
});

describe('M04 payloads', () => {
  it('accepts a well-formed bill payment', () => {
    const payload = {
      billId: '11111111-1111-4111-8111-111111111111',
      userId: 'u1',
      billerId: 'kelectric',
      category: 'electricity',
      reference: '0400123456789',
      asset: 'USD',
      amount: '42.50',
      fee: '0.00',
      entryId: '22222222-2222-4222-8222-222222222222',
      autopayRuleId: null,
    };
    expect(validateEvent(Topics.bill.paid, event(Topics.bill.paid, payload)).ok).toBe(true);
  });

  it('rejects a biller category the simulator does not cover', () => {
    // A typo'd category produces a biller the directory cannot show and the
    // categoriser cannot classify — silently, since both would just find
    // nothing.
    const bad = {
      billId: '11111111-1111-4111-8111-111111111111',
      userId: 'u1',
      billerId: 'x',
      category: 'electricty',
      reference: '1',
      asset: 'USD',
      amount: '1.00',
      fee: '0.00',
      entryId: '22222222-2222-4222-8222-222222222222',
      autopayRuleId: null,
    };
    expect(validateEvent(Topics.bill.paid, event(Topics.bill.paid, bad)).ok).toBe(false);
  });

  it('rejects a float rate on a remittance quote', () => {
    // ADR-006: money and rates cross the wire as decimal strings. A float rate
    // compounds through the FX leg, and the error lands in someone's payout.
    const quote = {
      quoteId: '33333333-3333-4333-8333-333333333333',
      userId: 'u1',
      corridor: 'GBP-PKR',
      sendAsset: 'GBP',
      receiveAsset: 'PKR',
      sendAmount: '100.00',
      receiveAmount: '35000.00',
      fee: '2.50',
      rate: 350.0 as unknown as string,
      delivery: 'bank',
      estimatedMinutes: 30,
      expiresAt: new Date().toISOString(),
    };
    expect(validateEvent(Topics.remittance.quoted, event(Topics.remittance.quoted, quote)).ok).toBe(
      false,
    );
  });

  it('caps a payout batch at ten thousand items', () => {
    // M04 §Outputs sets the ceiling. Asserted at the contract so an oversized
    // batch is refused before it is queued rather than after it has been
    // chunked and half-executed.
    const base = {
      batchId: '44444444-4444-4444-8444-444444444444',
      userId: 'u1',
      asset: 'USD',
      totalAmount: '10.00',
      source: 'csv' as const,
    };
    const topic = Topics.payout.batchCreated;
    expect(validateEvent(topic, event(topic, { ...base, itemCount: 10_000 })).ok).toBe(true);
    expect(validateEvent(topic, event(topic, { ...base, itemCount: 10_001 })).ok).toBe(false);
  });

  it('requires a failed payout item to carry a reason and no ledger entry', () => {
    // The two must agree: a failure that reports an entryId claims money moved,
    // and reconciliation would then disagree with the ledger. The contract
    // cannot enforce the relationship, so the shape at least makes both
    // nullable in the right direction and the test states the intent.
    const topic = Topics.payout.itemCompleted;
    const failed = {
      batchId: '44444444-4444-4444-8444-444444444444',
      itemId: '55555555-5555-4555-8555-555555555555',
      userId: 'u1',
      rowNumber: 7,
      status: 'failed' as const,
      asset: 'USD',
      amount: '10.00',
      error: 'unknown recipient',
      entryId: null,
    };
    expect(validateEvent(topic, event(topic, failed)).ok).toBe(true);
  });
});

describe('M06 payloads', () => {
  const check = (topic: string, payload: Record<string, unknown>) => validateEvent(topic, event(topic, payload));

  it('every M06 catalogue topic has a payload contract', () => {
    const m06 = [
      'merchant.onboarded',
      'merchant.payment.succeeded',
      'merchant.payment.refunded',
      'webhook.delivered',
      'webhook.failed',
      'invoice.paid',
      'subscription.charged',
      'subscription.payment_failed',
      'settlement.completed',
      'dispute.opened',
      'dispute.resolved',
    ];
    // Literal strings on purpose, copied from doc 13 §2: a renamed constant in
    // topics.ts would otherwise pass this test by moving with it.
    for (const topic of m06) expect(Object.keys(PAYLOAD_CONTRACTS)).toContain(topic);
  });

  it('refuses the P06 shorthand names the catalogue replaced', () => {
    for (const shorthand of ['merchant.payment', 'payment.succeeded']) {
      const r = check(shorthand, {});
      expect(r.ok === false && r.where).toBe('topic');
    }
  });

  it('refuses a payment whose fee, reserve and net do not make its amount', () => {
    // The wallet net (88.50) on a card payment (fee 3.20): each figure is a
    // valid decimal string, and together they are 1.70 out.
    const bad = { ...SAMPLES[Topics.merchant.paymentSucceeded], net: '88.50' };
    const r = check(Topics.merchant.paymentSucceeded, bad);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.message).toMatch(/fee \+ reserve \+ net/);
  });

  it('refuses a settlement whose settled or net figure does not follow from its parts', () => {
    const sample = SAMPLES[Topics.settlement.completed]!;
    expect(check(Topics.settlement.completed, { ...sample, settled: '140.00' }).ok).toBe(false);
    expect(check(Topics.settlement.completed, { ...sample, net: '139.90' }).ok).toBe(false);
  });

  it('accepts a settlement that only releases reserve', () => {
    // A run can settle no new payments and still release old reserve — the
    // zero-payment case the arithmetic must not special-case.
    const ok = check(Topics.settlement.completed, {
      ...SAMPLES[Topics.settlement.completed],
      paymentCount: 0,
      gross: '0.00',
      fees: '0.00',
      reserveHeld: '0.00',
      adjustments: '0.00',
      settled: '0.00',
      recovered: '0.00',
      reserveReleased: '10.00',
      net: '10.00',
    });
    expect(ok.ok, ok.ok ? '' : ok.message).toBe(true);
  });

  it('refuses a "delivered" webhook that got a non-2xx answer', () => {
    const bad = { ...SAMPLES[Topics.webhook.delivered], statusCode: 500 };
    expect(check(Topics.webhook.delivered, bad).ok).toBe(false);
  });

  it('refuses a dispute state outside the P06 workflow', () => {
    const bad = { ...SAMPLES[Topics.dispute.updated], state: 'escalated' };
    expect(check(Topics.dispute.updated, bad).ok).toBe(false);
  });

  it('requires an email-only invoice customer to be an explicit null user', () => {
    const { customerUserId: _omitted, ...rest } = SAMPLES[Topics.invoice.sent]!;
    expect(check(Topics.invoice.sent, rest).ok).toBe(false);
    expect(check(Topics.invoice.sent, { ...rest, customerUserId: null }).ok).toBe(true);
  });
});

describe('envelope', () => {
  it('assigns a unique id to every event (the consumer dedupe key)', () => {
    const ids = new Set(
      Array.from({ length: 25 }, () => event(Topics.wallet.opened, { userId: 'u', asset: 'USD' }).id),
    );
    expect(ids.size).toBe(25);
  });

  it('rejects an envelope missing a required field', () => {
    const good = event(Topics.wallet.opened, { userId: 'u', asset: 'USD' });
    for (const key of ['id', 'type', 'occurredAt', 'traceId', 'aggregateId']) {
      const broken = { ...good } as Record<string, unknown>;
      delete broken[key];
      expect(eventEnvelopeSchema.safeParse(broken).success, `missing ${key}`).toBe(false);
    }
  });
});

describe('payload contracts', () => {
  it('covers every contracted topic with a sample', () => {
    expect(Object.keys(PAYLOAD_CONTRACTS).filter((t) => !(t in SAMPLES))).toEqual([]);
  });

  for (const [topic, payload] of Object.entries(SAMPLES)) {
    it(`${topic} accepts its documented payload`, () => {
      const result = validateEvent(topic, event(topic, payload));
      expect(result.ok, result.ok ? '' : result.message).toBe(true);
    });

    it(`${topic} tolerates an added field (BACKWARD)`, () => {
      expect(validateEvent(topic, event(topic, { ...payload, futureField: 'x' })).ok).toBe(true);
    });

    it(`${topic} rejects a payload with a required field removed`, () => {
      const [first, ...rest] = Object.keys(payload);
      const trimmed = Object.fromEntries(rest.map((k) => [k, payload[k]]));
      expect(validateEvent(topic, event(topic, trimmed)).ok, `dropping ${first} should fail`).toBe(false);
    });
  }
});

describe('violations that would break a consumer', () => {
  it('rejects money sent as a number rather than a decimal string (ADR-006)', () => {
    const bad = { ...SAMPLES[Topics.pay.p2pSent], amount: 25 };
    expect(validateEvent(Topics.pay.p2pSent, event(Topics.pay.p2pSent, bad)).ok).toBe(false);
  });

  it('rejects an unknown bank-transfer status', () => {
    const bad = { ...SAMPLES[Topics.transfer.bankStatusChanged], to: 'teleported' };
    expect(
      validateEvent(Topics.transfer.bankStatusChanged, event(Topics.transfer.bankStatusChanged, bad)).ok,
    ).toBe(false);
  });

  it('rejects an unknown recipient channel', () => {
    const bad = { ...SAMPLES[Topics.pay.p2pSent], channel: 'telepathy' };
    expect(validateEvent(Topics.pay.p2pSent, event(Topics.pay.p2pSent, bad)).ok).toBe(false);
  });

  it('requires a guest link payment to carry an explicit null payer', () => {
    // `undefined` would let a consumer mistake a guest payment for a missing
    // field; the contract forces the distinction to be stated.
    const { payerUserId: _omitted, ...withoutPayer } = SAMPLES[Topics.pay.linkPaid]!;
    expect(validateEvent(Topics.pay.linkPaid, event(Topics.pay.linkPaid, withoutPayer)).ok).toBe(false);
  });

  it('rejects an envelope whose type disagrees with its topic', () => {
    const e = event(Topics.wallet.opened, SAMPLES[Topics.wallet.opened]!);
    const result = validateEvent(Topics.wallet.closed, e);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.where).toBe('envelope');
  });

  it('rejects the module-doc shorthand name outright', () => {
    const result = validateEvent('payment.sent', event('payment.sent', {}));
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.where).toBe('topic');
  });
});
