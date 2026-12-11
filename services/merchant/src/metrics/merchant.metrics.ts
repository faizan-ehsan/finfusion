import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, MetricsService } from '@finfusion/platform';

/**
 * M06 §9 names four Grafana signals — **merchant TPV, webhook success rate,
 * settlement backlog, dispute aging** — and each has a series here, plus the
 * outbox pair every service exports since P5.10 and the checkout latency P06
 * sets a budget for (<200 ms).
 *
 * Registered on `MetricsService.registry`, the one `/metrics` scrapes — the
 * default prom-client registry is how a metric increments and never appears
 * (card-issuing's first draft). Labels stay bounded: never a merchant id, a
 * user id or an amount. Per-merchant numbers belong in the portal, which reads
 * the database; Prometheus is for the platform.
 */
@Injectable()
export class MerchantMetrics {
  /** TPV, as a counter of major-unit value per asset and method. `rate()` over it is the chart. */
  readonly tpv: Counter<'asset' | 'method'>;
  readonly payments: Counter<'method' | 'outcome' | 'mode'>;
  readonly refunds: Counter<'asset'>;

  readonly checkoutCreateLatency: Histogram<string>;

  /** Webhook success rate: one counter, outcome-labelled, so the ratio comes from one series. */
  readonly webhookDeliveries: Counter<'outcome'>;
  readonly webhookLatency: Histogram<string>;
  readonly webhookPending: Gauge<string>;
  readonly webhookDeadLettered: Gauge<string>;

  /** Settlement backlog: payments past their T+2 not yet settled, and their value. */
  readonly settlementBacklog: Gauge<string>;
  readonly settlementsCompleted: Counter<'asset'>;
  /** Runs built but not yet posted — the ledger is slow or refusing. Non-zero for long is a page. */
  readonly settlementRunsPending: Gauge<string>;
  readonly withdrawals: Counter<'outcome'>;

  /** Dispute aging: open disputes by age bucket, and the oldest one's age. */
  readonly disputesOpen: Gauge<'age'>;
  readonly disputeOldestSeconds: Gauge<string>;
  readonly disputesResolved: Counter<'outcome'>;

  readonly kybDecisions: Counter<'status'>;

  readonly outboxDelivered: Counter<'topic'>;
  readonly outboxFailures: Counter<'topic'>;
  readonly outboxPending: Gauge<string>;
  readonly outboxDeadLettered: Gauge<string>;

  constructor(metrics: MetricsService) {
    const registers = [metrics.registry];

    this.tpv = new Counter({
      name: 'finfusion_merchant_tpv_total',
      help: 'Total payment volume accepted by merchants, in major units, live mode only',
      labelNames: ['asset', 'method'] as const,
      registers,
    });
    this.payments = new Counter({
      name: 'finfusion_merchant_payments_total',
      help: 'Merchant payment attempts by method, outcome and mode (live/test)',
      labelNames: ['method', 'outcome', 'mode'] as const,
      registers,
    });
    this.refunds = new Counter({
      name: 'finfusion_merchant_refunds_total',
      help: 'Merchant refunds issued',
      labelNames: ['asset'] as const,
      registers,
    });
    this.checkoutCreateLatency = new Histogram({
      name: 'finfusion_merchant_checkout_create_seconds',
      help: 'Checkout session creation latency (P06 budget: 200 ms)',
      buckets: [0.01, 0.025, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 1],
      registers,
    });

    this.webhookDeliveries = new Counter({
      name: 'finfusion_merchant_webhook_deliveries_total',
      help: 'Webhook delivery attempts by outcome (success, failure, dead_lettered)',
      labelNames: ['outcome'] as const,
      registers,
    });
    this.webhookLatency = new Histogram({
      name: 'finfusion_merchant_webhook_latency_seconds',
      help: 'Time for a merchant endpoint to answer a webhook',
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
      registers,
    });
    this.webhookPending = new Gauge({
      name: 'finfusion_merchant_webhooks_pending',
      help: 'Webhook deliveries waiting for their next attempt',
      registers,
    });
    this.webhookDeadLettered = new Gauge({
      name: 'finfusion_merchant_webhooks_dead_lettered',
      help: 'Webhook deliveries that exhausted their retries',
      registers,
    });

    this.settlementBacklog = new Gauge({
      name: 'finfusion_merchant_settlement_backlog',
      help: 'Payments past their settlement date and not yet settled',
      registers,
    });
    this.settlementsCompleted = new Counter({
      name: 'finfusion_merchant_settlements_total',
      help: 'Settlement runs completed per asset',
      labelNames: ['asset'] as const,
      registers,
    });
    this.settlementRunsPending = new Gauge({
      name: 'finfusion_merchant_settlement_runs_pending',
      help: 'Settlement runs built and waiting for their ledger entries',
      registers,
    });
    this.withdrawals = new Counter({
      name: 'finfusion_merchant_withdrawals_total',
      help: 'Withdrawals to the owner wallet, by outcome',
      labelNames: ['outcome'] as const,
      registers,
    });

    this.disputesOpen = new Gauge({
      name: 'finfusion_merchant_disputes_open',
      help: 'Open disputes by age bucket',
      labelNames: ['age'] as const,
      registers,
    });
    this.disputeOldestSeconds = new Gauge({
      name: 'finfusion_merchant_dispute_oldest_seconds',
      help: 'Age of the oldest open dispute',
      registers,
    });
    this.disputesResolved = new Counter({
      name: 'finfusion_merchant_disputes_resolved_total',
      help: 'Disputes resolved, by outcome from the merchant side',
      labelNames: ['outcome'] as const,
      registers,
    });

    this.kybDecisions = new Counter({
      name: 'finfusion_merchant_kyb_decisions_total',
      help: 'Business verification outcomes seen by the merchant service',
      labelNames: ['status'] as const,
      registers,
    });

    this.outboxDelivered = new Counter({
      name: 'finfusion_merchant_outbox_delivered_total',
      help: 'Merchant outbox rows delivered',
      labelNames: ['topic'] as const,
      registers,
    });
    this.outboxFailures = new Counter({
      name: 'finfusion_merchant_outbox_failures_total',
      help: 'Merchant outbox delivery failures',
      labelNames: ['topic'] as const,
      registers,
    });
    this.outboxPending = new Gauge({
      name: 'finfusion_merchant_outbox_pending',
      help: 'Merchant outbox rows waiting to be delivered',
      registers,
    });
    this.outboxDeadLettered = new Gauge({
      name: 'finfusion_merchant_outbox_dead_lettered',
      help: 'Merchant outbox rows that exhausted their attempts',
      registers,
    });
  }
}
