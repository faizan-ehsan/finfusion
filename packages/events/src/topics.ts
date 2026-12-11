/**
 * Canonical Kafka topic names (per event-catalog §2). Naming: <domain>.<entity>.<event>.
 * Source of truth for producers/consumers so topic strings are never hand-typed.
 * Extended as each module ships.
 */
export const Topics = {
  identity: {
    userRegistered: 'identity.user.registered',
    otpIssued: 'identity.otp.issued',
    kycSubmitted: 'identity.kyc.submitted',
    kycApproved: 'identity.kyc.approved',
    kycRejected: 'identity.kyc.rejected',
    sessionCreated: 'identity.session.created',
    sessionRevoked: 'identity.session.revoked',
    deviceNew: 'identity.device.new',
  },
  notify: {
    messageQueued: 'notify.message.queued',
    messageDelivered: 'notify.message.delivered',
    messageFailed: 'notify.message.failed',
  },
  ledger: {
    entryPosted: 'ledger.entry.posted',
    invariantBreached: 'ledger.invariant.breached',
  },

  /** M02 — Money Core. */
  wallet: {
    opened: 'wallet.opened',
    closed: 'wallet.closed',
    /**
     * SANDBOX EXTENSION — not in the production catalogue. Demo funding only
     * exists in the sandbox build; declared explicitly so it reads as a
     * deliberate addition rather than a typo.
     */
    demoFunded: 'wallet.demo_funded',
  },

  /** M02 — FX. */
  fx: {
    quoteIssued: 'fx.quote.issued',
    converted: 'fx.converted',
    alertTriggered: 'fx.alert.triggered',
  },

  /**
   * M03 — Payments I.
   *
   * NOTE: `modules/M03-payments-i.md` §4 names these `payment.sent`,
   * `transfer.status.changed`, `request.created` and `link.paid`. Those
   * contradict the event catalogue (doc 13 §2), which is the binding
   * cross-cutting contract for the backbone. The catalogue names win; the
   * module doc's shorthand is treated as prose, not spec.
   */
  pay: {
    p2pSent: 'pay.p2p.sent',
    requestCreated: 'pay.request.created',
    /**
     * ADDITION — not in doc 13 §2.
     *
     * M03 §1 lists "reminders" as a feature but the catalogue has no topic for
     * them, and a reminder that reaches nobody is not a reminder. Emitting it
     * uncatalogued would have been worse: the honest fix is to catalogue it
     * rather than to keep it invisible.
     *
     * Declared in `__tests__/catalogue-conformance.spec.ts`. When this comment
     * was written it appealed to a conformance check that did not exist — the
     * check is real as of P4.1, and this topic is declared there with a reason.
     */
    requestReminded: 'pay.request.reminded',
    linkPaid: 'pay.link.paid',
    scheduledExecuted: 'pay.scheduled.executed',
    /**
     * ADDITION — not in doc 13 §2, same reasoning as `requestReminded`.
     *
     * The catalogue has a topic for a schedule that ran and none for one that
     * did not. A standing order that has quietly stopped paying is worse than
     * one that visibly failed, so the failure needs to reach the user too.
     * Declared in `__tests__/catalogue-conformance.spec.ts`.
     */
    scheduledFailed: 'pay.scheduled.failed',
  },

  /** M03 — bank rails. */
  transfer: {
    bankInitiated: 'transfer.bank.initiated',
    bankStatusChanged: 'transfer.bank.status_changed',
  },

  /**
   * M04 — Payments II: bills and top-ups.
   *
   * Names taken from the event catalogue (doc 13 §2), which is binding, rather
   * than from `phases/P04-payments-ii.md` §Backend, whose shorthand writes
   * `remittance.status.changed` with dots where the catalogue has
   * `remittance.status_changed` with an underscore. The catalogue matches the
   * existing `transfer.bank.status_changed`, so it is also the consistent
   * choice — but it would win regardless. Same precedent as M03, recorded at
   * the top of the `pay` namespace.
   */
  bill: {
    /**
     * Emitted on a successful biller lookup, before any money moves.
     *
     * Worth a topic of its own because a fetch is the point where a wrong
     * reference number is still harmless. Fraud and support both care about the
     * lookup that preceded a payment, and a fetch that is never followed by a
     * payment is itself a signal.
     */
    fetched: 'bill.fetched',
    paid: 'bill.paid',

    /**
     * ADDITION — not in doc 13 §2.
     *
     * "Due reminders" are named in P04 §Backend and M04 §4, in the same breath
     * as saved billers and the auto-pay engine. Nothing in the catalogue covers
     * telling someone a bill is coming, and it is the one message in the bills
     * subsystem that arrives when the user is *not* in the app — which is the
     * entire reason it exists.
     */
    dueReminder: 'bill.due_reminder',

    /**
     * ADDITION — not in doc 13 §2.
     *
     * Auto-pay success needs no topic of its own: it is `bill.paid` carrying an
     * `autopayRuleId`, exactly as `docs/posting-schemes.md` §3d says the ledger
     * entry is S10 either way. Inventing `bill.autopay.paid` would give one
     * movement two names and force every consumer to handle both.
     *
     * A *failure* is different, and it is the more important of the two. It is
     * the only signal that something did **not** happen — the same argument
     * that made `pay.scheduled.failed` the most important notification in M03.
     * A rent payment that quietly stopped is discovered by the landlord; an
     * electricity bill that quietly stopped is discovered in the dark.
     *
     * One topic covers every way a rule declines to pay — over its cap, out of
     * funds, or paused after repeated failures — because from the user's side
     * they are one event ("it did not pay, here is why") and splitting them
     * would mean a consumer that handles two of three looks correct.
     */
    autopayFailed: 'bill.autopay.failed',
  },

  topup: {
    completed: 'topup.completed',
    /**
     * ADDITION — not in doc 13 §2.
     *
     * P04 §Outputs lists "donations & vouchers" under top-ups, and the
     * catalogue has no topic for either. Both move real money out of a wallet,
     * so a movement with no event is a movement no consumer can react to —
     * notifications, receipts and analytics all read the bus.
     *
     * Declared as an addition in `__tests__/catalogue-conformance.spec.ts`,
     * which parses `roadmap/13-event-catalog.md` and fails on any topic that is
     * neither catalogued nor declared with a reason.
     *
     * That check did not exist when this comment first claimed it did — several
     * comments in this repo justified decisions by appealing to a "conformance
     * check" that was never written. It exists now, and found `wallet.demo_funded`
     * uncatalogued since Phase 2 on its first run.
     */
    donationMade: 'topup.donation.made',
    /** ADDITION — see `donationMade`. Purchase or redemption of a voucher. */
    voucherIssued: 'topup.voucher.issued',
  },

  /** M04 — cross-border. */
  remittance: {
    quoted: 'remittance.quoted',
    statusChanged: 'remittance.status_changed',
  },

  /** M04 — mass payouts. */
  payout: {
    batchCreated: 'payout.batch.created',
    itemCompleted: 'payout.item.completed',

    /**
     * ADDITION — not in doc 13 §2.
     *
     * The catalogue has a topic for a batch starting and one for each item
     * finishing, and none for the batch itself being done. Those are not the
     * same thing: a 10,000-row payroll emits 10,000 item events, and a consumer
     * that had to fold them to learn the run had ended would be reimplementing
     * the counters the batch already keeps.
     *
     * It also matters because this is the message that arrives when nobody is
     * watching. A batch runs for minutes; the person who uploaded it has closed
     * the tab. "8,950 of 9,000 sent" is the only way they learn about the fifty
     * that did not — and notifying per item instead would mean ten thousand
     * notifications for one payroll run.
     *
     * Same argument as `pay.scheduled.failed`: the catalogue covers the happy
     * path and omits the signal that something needs attention.
     */
    batchCompleted: 'payout.batch.completed',
  },

  /** M04 — savings and term deposits. */
  savings: {
    accrued: 'savings.accrued',

    /**
     * ADDITION — not in doc 13 §2.
     *
     * The catalogue has a topic for profit accruing and none for the deposit
     * finishing. Those are different facts and only one of them needs anybody
     * to do something: an accrual is a number going up while the user is not
     * looking, whereas maturity means the money is theirs to take and the
     * product has stopped earning.
     *
     * Folding it into `savings.accrued` would also be wrong on its own terms —
     * maturity credits nothing, so it would be an accrual event with a zero
     * amount, which is the sort of thing a consumer filters out.
     *
     * Same argument as `pay.scheduled.failed` and `payout.batch.completed`: the
     * catalogue covers the happy path and omits the signal that needs
     * attention.
     */
    matured: 'savings.matured',
  },

  /**
   * M05 — cards.
   *
   * Names taken from the event catalogue (doc 13 §2), not from
   * `phases/P05-cards.md` §Backend, whose shorthand collapses the set to
   * `card.created/auth/captured/refunded/chargeback/frozen`. The catalogue is
   * more granular and it is binding — the same call M04 recorded at the top of
   * the `bill` namespace.
   *
   * The granularity earns itself here. The catalogue splits an authorization
   * into **requested** and then **approved** or **declined**, which is the shape
   * a card network actually has: a request arrives, a decision follows, and the
   * two are separated by the control evaluation and possibly a 3DS challenge
   * lasting minutes. A single `card.authorized` carrying an `approved` boolean —
   * the tempting simplification — would make "how many authorizations are we
   * being asked for" unanswerable without also counting outcomes, and that
   * ratio is the fraud signal M12 wants. Consumers wanting both outcomes
   * subscribe to `card.auth.*`, which is what topic hierarchies are for.
   */
  card: {
    created: 'card.created',

    /** The network asked. Emitted before controls are evaluated. */
    authRequested: 'card.auth.requested',
    authApproved: 'card.auth.approved',
    authDeclined: 'card.auth.declined',

    captured: 'card.captured',
    refunded: 'card.refunded',
    chargebackOpened: 'card.chargeback.opened',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts` (P6.8).
     *
     * S30: a FinFusion merchant won the dispute behind a chargeback, so the
     * money S20 returned to the cardholder goes back to the network. It is money
     * leaving a wallet, and the cardholder's feed must show it.
     */
    chargebackReversed: 'card.chargeback.reversed',

    /**
     * Frozen *and* unfrozen, carrying which. The catalogue lists only
     * `card.frozen`; emitting it with `frozen: false` for an unfreeze keeps to
     * the catalogued name while making the state legible, rather than inventing
     * `card.unfrozen` beside it.
     */
    frozen: 'card.frozen',

    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * A physical card moving ordered → printed → shipped → delivered is the one
     * card event that arrives while the user is not in the app, and it is the
     * entire point of the delivery-tracking screen M05 §2 asks for. Same
     * argument as `bill.due_reminder` and `savings.matured`: the catalogue
     * covers the money path and omits the message that has to reach a person.
     */
    orderStatusChanged: 'card.order.status_changed',

    /**
     * ADDITION (P5.11) — declared in `catalogue-conformance.spec.ts`.
     *
     * A 3-D Secure challenge was issued and is waiting for the cardholder. The
     * mobile screen list says the challenge screen is "push-triggered", and real
     * issuers work exactly that way: the purchase happens on a merchant's site,
     * the confirmation happens on the phone. Without this there was no push to
     * trigger anything, and the challenge simply expired unless the same page
     * that started the purchase also showed it. Carries no code — the code is a
     * credential and goes out of band.
     */
    threeDsChallenged: 'card.3ds.challenged',

    /**
     * ADDITION (P5.11) — declared in `catalogue-conformance.spec.ts`.
     *
     * The card was added to Apple Pay or Google Pay. A new device credential is
     * the event a cardholder most needs to hear about when it was not them —
     * provisioning a stolen card into an attacker's phone is the textbook wallet
     * fraud — so it is catalogued rather than left as an audit row only.
     */
    walletProvisioned: 'card.wallet.provisioned',
  },

  /**
   * M06 — the merchant suite.
   *
   * Names from the event catalogue (doc 13 §2), not from P06 §Backend, whose
   * shorthand is `merchant.payment` and `dispute.updated`. The catalogue splits
   * the first into `merchant.payment.succeeded` / `.refunded`, and has
   * `dispute.opened` / `dispute.resolved` where P06 has one topic — the same call
   * M03, M04 and M05 recorded above.
   *
   * ## Bus events are live-mode only
   *
   * A test-mode (`ffk_test_`) payment moves no money (ADR-014 §7) and must not
   * reach a customer's notifications, the activity feed or analytics. It still
   * fires the merchant's **webhooks** — that is what the sandbox is for — but
   * webhooks are the merchant-facing API, dispatched by the merchant service's
   * own webhook module, and are not these topics.
   */
  merchant: {
    onboarded: 'merchant.onboarded',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * The catalogue has a topic for KYB passing and none for the two outcomes
     * that need the owner to do something: a reviewer asking for more
     * information, and a rejection. One topic carrying `status`, because to the
     * owner both read "your verification needs you — here is why", and a
     * business owner waiting on a review is the person least likely to be
     * looking at the portal when it is decided.
     */
    kybActionRequired: 'merchant.kyb.action_required',
    paymentSucceeded: 'merchant.payment.succeeded',
    paymentRefunded: 'merchant.payment.refunded',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * S29: settled money moves to the owner's own wallet. Every other movement
     * out of a balance in this platform has a topic (`topup.voucher.issued`,
     * `topup.donation.made`), because the activity feed, receipts and analytics
     * all read the bus. A withdrawal without one would be the only money
     * movement the owner's activity feed never shows.
     */
    withdrawalCompleted: 'merchant.withdrawal.completed',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * The screens doc's "Team & roles" page invites staff. An invitation has to
     * reach the person invited, who by definition is not yet in the portal and
     * has no reason to open it — the same argument as `bill.due_reminder`.
     */
    memberInvited: 'merchant.member.invited',
  },

  /** M06 — outbound webhook delivery, as seen by the platform. */
  webhook: {
    delivered: 'webhook.delivered',
    /** Emitted once, when a delivery is dead-lettered after its last retry. */
    failed: 'webhook.failed',
  },

  /** M06 — invoicing. */
  invoice: {
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * P06 §Outputs names "send" and "reminders" for invoices; the catalogue has
     * only `invoice.paid`. Sending is the whole act of invoicing — an invoice
     * nobody is told about is a draft. One topic for both, carrying `reminder`,
     * for the same reason `bill.due_reminder` is one topic: to the customer it is
     * one message ("you owe this merchant this much by then").
     */
    sent: 'invoice.sent',
    /** Every payment against the invoice, partial ones included. */
    paid: 'invoice.paid',
  },

  /** M06 — subscriptions. */
  subscription: {
    charged: 'subscription.charged',
    /**
     * Each failed attempt, with `canceled: true` on the one that ends dunning.
     * The same shape as `bill.autopay.failed`'s `paused`: "this attempt failed"
     * and "it will not try again" are different situations.
     */
    paymentFailed: 'subscription.payment_failed',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * P06 names trials. A free trial that turns into a charge without warning is
     * the textbook subscription complaint, and card-network rules for trial
     * offers require the notice. This is the only subscription message that has
     * to arrive *before* money moves.
     */
    trialEnding: 'subscription.trial_ending',
  },

  /** M06 — settlement (S23, S24). */
  settlement: {
    completed: 'settlement.completed',
  },

  /** M06 — the disputes resolution center. */
  dispute: {
    opened: 'dispute.opened',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`.
     *
     * P06 §Backend and M06 §4 both name `dispute.updated`; the catalogue has
     * only opened and resolved. The workflow P06 specifies runs
     * open → evidence → review → resolved "both sides", and each middle step is
     * one party waiting for the other — a merchant who never hears that the
     * customer replied misses the evidence deadline and loses by default.
     */
    updated: 'dispute.updated',
    resolved: 'dispute.resolved',
  },

  /**
   * M07 — the agent cash network (S31–S35, ADR-019). Catalogued names; each
   * gains a payload contract in `contracts.ts` when its producer is built.
   */
  agent: {
    cashInCompleted: 'agent.cashin.completed',
    cashOutCompleted: 'agent.cashout.completed',
    settled: 'agent.settled',
    /**
     * ADDITION — declared in `catalogue-conformance.spec.ts`. An application
     * decided (approved, rejected), an agent suspended or reinstated, or a
     * person invited into a super-agent's network: each is something the agent
     * must be told, and no catalogued topic says it.
     */
    statusChanged: 'agent.status_changed',
    /**
     * ADDITION — declared there too. A super-agent moved float to or from one
     * of their sub-agents (S34); the sub-agent's float changed without them
     * doing anything, and they need to know before they serve a customer.
     */
    floatTransferred: 'agent.float.transferred',
  },

  /** M07 — rewards (S36). */
  cashback: {
    granted: 'cashback.granted',
  },

  /** M07 — referrals (S36). */
  referral: {
    completed: 'referral.completed',
  },

  /** M07 — nano-loans (S39–S42). */
  loan: {
    disbursed: 'loan.disbursed',
    repaid: 'loan.repaid',
    defaulted: 'loan.defaulted',
  },

  // Placeholder namespaces filled in by their modules:
  // spot, deriv, trade_ext, chain, fraud, compliance, admin, reporting
} as const;

/** Every topic this platform is known to produce, flattened. */
export const ALL_TOPICS: readonly string[] = Object.values(Topics).flatMap((ns) =>
  Object.values(ns as Record<string, string>),
);

export type TopicName = string;

/** Dead-letter topic for any topic. */
export function dlqOf(topic: TopicName): TopicName {
  return `${topic}.dlq`;
}
