import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, MetricsService } from '@finfusion/platform';

/**
 * The three signals M05 §9 names — auth approve/decline rate, 3DS challenge
 * rate, capture latency — plus the two a card operator asks for the moment
 * something looks wrong.
 *
 * Registered against `MetricsService.registry`, which is the registry the
 * platform's `/metrics` route actually scrapes. Reaching for `prom-client`'s
 * default registry instead is the usual reason a metric exists, increments, and
 * never appears — the first draft of this file did exactly that.
 *
 * Label cardinality stays bounded: no label is ever a card id, a user id or an
 * amount. A metric labelled by something unbounded stops being a metric and
 * becomes a slow, expensive log.
 */
@Injectable()
export class CardMetrics {
  /**
   * The approve/decline rate, as one counter with an `outcome` label rather than
   * two counters.
   *
   * A rate needs both halves from the same series, or the ratio has to be
   * assembled in the dashboard from two independently-reset counters. The
   * `decline_code` label is what makes it actionable: "declines are up" is an
   * alert, "declines are up and they are all `insufficient_funds`" is an answer.
   */
  readonly authorizations: Counter<'outcome' | 'decline_code' | 'channel'>;

  /** 3DS challenge rate: issued vs verified vs failed vs expired. */
  readonly threeDs: Counter<'outcome'>;

  /**
   * Capture latency, measured from the *authorization* rather than from the
   * request arriving.
   *
   * The time a capture takes us to process is a few milliseconds and tells
   * nobody anything. The interesting number is how long a cardholder's money sat
   * held before the merchant took it, because that is what they experience and
   * what the seven-day expiry exists to bound. Buckets run to a week for the
   * same reason.
   */
  readonly captureLatency: Histogram<string>;

  /**
   * The decision's own latency, against the <50 ms budget in P05 §Backend.
   *
   * ## What this does and does not contain
   *
   * It covers resolving the card by token, loading its controls and limits, and
   * running `evaluateControls`. It stops **before** the ledger hold.
   *
   * That boundary is the whole point, and the first version got it wrong. The
   * timer wrapped the entire handler — including a cross-service HTTP POST that
   * moves money — so a metric named `decision_seconds`, documented as the 50 ms
   * budget and bucketed around 50 ms, was measuring something that can never be
   * inside it. `k6/card-authorize.js` reported a decision p95 of **200 ms**
   * against an end-to-end p95 of 182 ms: a subset larger than its superset,
   * which is the arithmetic telling you the span is wrong.
   *
   * P05 asks for "auth decision <50 ms evaluating controls + balance". The
   * balance *check* is the ledger's 422, and that is a separate operation with
   * its own budget in money-core; what this service can be held to is the part
   * it computes itself.
   */
  readonly decisionLatency: Histogram<string>;

  /**
   * The whole authorization, end to end — what a card network waits for.
   *
   * A second histogram rather than a wider bucket set on the first, because
   * these are two different claims with two different owners. Collapsing them is
   * how a 200 ms ledger write ends up reported as a slow decision engine.
   */
  readonly authorizeLatency: Histogram<string>;

  readonly cardsIssued: Counter<'type'>;
  readonly reveals: Counter<string>;

  /**
   * Money held against open authorizations.
   *
   * A gauge rather than a counter because it goes down, and it is the number
   * that answers "why is my available balance lower than I expect" — the most
   * common card support question there is.
   */
  readonly openHolds: Gauge<'asset'>;

  /** Expired holds the release job has given up on — each one is a person's money. */
  readonly expiryStuck: Gauge<string>;

  /** Outbox delivery and backlog. See the comment where these are constructed. */
  readonly outboxDelivered: Counter<'topic'>;
  readonly outboxFailures: Counter<'topic'>;
  readonly outboxPending: Gauge<string>;
  readonly outboxDeadLettered: Gauge<string>;

  constructor(metrics: MetricsService) {
    const registers = [metrics.registry];

    this.authorizations = new Counter({
      name: 'finfusion_card_authorizations_total',
      help: 'Card authorization decisions, by outcome, decline reason and channel.',
      labelNames: ['outcome', 'decline_code', 'channel'] as const,
      registers,
    });

    this.threeDs = new Counter({
      name: 'finfusion_card_3ds_total',
      help: '3-D Secure challenges, by outcome.',
      labelNames: ['outcome'] as const,
      registers,
    });

    this.captureLatency = new Histogram({
      name: 'finfusion_card_capture_delay_seconds',
      help: 'Seconds between an authorization being approved and being captured.',
      buckets: [1, 10, 60, 300, 3600, 86_400, 259_200, 604_800],
      registers,
    });

    this.decisionLatency = new Histogram({
      name: 'finfusion_card_decision_seconds',
      help: 'Controls + limits evaluation, excluding the ledger hold. The 50ms budget.',
      // Centred on 50ms so the boundaries that matter are near the budget.
      buckets: [0.005, 0.01, 0.025, 0.05, 0.08, 0.15, 0.3, 1],
      registers,
    });

    this.authorizeLatency = new Histogram({
      name: 'finfusion_card_authorize_seconds',
      help: 'The whole authorization including the ledger hold, as the network experiences it.',
      // Wider, because this one legitimately contains a cross-service write.
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers,
    });

    this.cardsIssued = new Counter({
      name: 'finfusion_cards_issued_total',
      help: 'Cards issued, by type.',
      labelNames: ['type'] as const,
      registers,
    });

    this.reveals = new Counter({
      name: 'finfusion_card_reveals_total',
      help: 'PAN/CVV reveals performed. Every one is step-up gated.',
      registers,
    });

    this.openHolds = new Gauge({
      name: 'finfusion_card_open_hold_minor',
      help: 'Minor units held against open card authorizations, by asset.',
      labelNames: ['asset'] as const,
      registers,
    });

    /*
     * ## The two gauges that would have made P5.7's worst bug visible on day one
     *
     * For the whole of M05 the card relay posted every event to a route that
     * does not exist. The outbox recorded a 404 in `last_error`, incremented
     * `attempts`, and retried — which is the correct behaviour and is also
     * completely silent. Nothing logged an error, no money was affected, and
     * 182 tests stayed green. Card notifications were simply never delivered,
     * and the first thing to notice was a live walk written three chunks later.
     *
     * `pending` rising monotonically from the moment a deploy lands is the shape
     * that says "the sink is refusing everything", and it is legible at a glance
     * on a graph in a way that a `last_error` column nobody queries is not. The
     * money and payments relays have had exactly these two gauges since M02 and
     * M03; card-issuing shipped without them, which is why this class is where
     * the lesson is written down.
     *
     * Prefixed `finfusion_card_` to match `finfusion_payments_outbox_*`. Money's
     * pair is unprefixed for historical reasons and is distinguished by its
     * scrape job; a third relay sharing that name would make the money panel
     * silently sum two services' backlogs, which is worse than a long name.
     */
    /*
     * Expired authorizations the release job has parked after repeated failure.
     *
     * Any value above zero is money held past the seven days the product
     * promises, which the system has stopped trying to return on its own. Before
     * P5.10 there was no cap and no gauge: the job retried the same failures
     * every tick, and fifty of them were enough to stop expiry for everyone —
     * silently, apart from a warning per row per tick in a log.
     */
    this.expiryStuck = new Gauge({
      name: 'finfusion_card_expiry_stuck',
      help: 'Expired card authorizations the release job has parked after repeated failure. Needs a person.',
      registers,
    });

    this.outboxDelivered = new Counter({
      name: 'finfusion_card_outbox_delivered_total',
      help: 'Card events relayed to the notification service, by topic.',
      labelNames: ['topic'] as const,
      registers,
    });

    this.outboxFailures = new Counter({
      name: 'finfusion_card_outbox_delivery_failures_total',
      help: 'Card event deliveries that failed and will be retried, by topic.',
      labelNames: ['topic'] as const,
      registers,
    });

    this.outboxPending = new Gauge({
      name: 'finfusion_card_outbox_pending',
      help: 'Undelivered card outbox rows. A steadily rising value means the sink is down.',
      registers,
    });

    this.outboxDeadLettered = new Gauge({
      name: 'finfusion_card_outbox_dead_lettered',
      help: 'Card outbox rows that exhausted their retries and need operator attention.',
      registers,
    });
  }
}
