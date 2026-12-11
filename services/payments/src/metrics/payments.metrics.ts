import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, MetricsService } from '@finfusion/platform';

/**
 * Domain metrics for the payments service (M03 §11: "Grafana: sends/sec, rail
 * latency, scheduled backlog").
 *
 * These answer operational questions the logs cannot: is money still moving, is
 * the rail getting slower, are people being blocked by limits they did not
 * expect. The money service got the same treatment in M02; without it, the only
 * signal that payments had stopped working would be a support ticket.
 *
 * Label cardinality is kept deliberately small — asset and status are bounded
 * sets, and no label is ever a user id, a payment id or an amount. A metric
 * labelled by anything unbounded stops being a metric and becomes a slow,
 * expensive log.
 */
@Injectable()
export class PaymentsMetrics {
  /** Every attempted payment, by what it was and how it ended. */
  readonly payments: Counter<'asset' | 'kind' | 'status'>;

  /** End-to-end send latency, against M03 §1's "P2P confirm <200ms" budget. */
  readonly sendDuration: Histogram<'kind'>;

  /** Rail state transitions — the shape of the wire lifecycle over time. */
  readonly transferTransitions: Counter<'rail' | 'to'>;

  /**
   * How long a transfer took from initiation to a terminal state.
   *
   * Buckets stretch to an hour because a real wire is measured in hours; the
   * sandbox compresses that, but the metric should not need re-tuning when the
   * timings are made realistic.
   */
  readonly railLatency: Histogram<'rail' | 'outcome'>;

  /** Link payments, split by whether the payer had an account. */
  readonly linkPayments: Counter<'guest'>;

  /**
   * Refusals, by reason. A spike here is usually a product problem — a limit
   * set too low, or a step-up prompt people cannot satisfy — rather than an
   * attack, and it is invisible in error logs because each one is a normal 4xx.
   */
  readonly refusals: Counter<'reason'>;

  /** Transfers currently in flight. A rising floor means the rail is stuck. */
  readonly transfersInFlight: Gauge<string>;

  /**
   * Schedules past their due time and not yet run (M03 §11's "scheduled
   * backlog"). Should sit at zero between ticks; a number that stays above it
   * means the executor is not keeping up, or is not running at all — and a
   * scheduler that has silently stopped produces no errors whatsoever.
   */
  readonly scheduledBacklog: Gauge<string>;

  /** Receipts, by how they ended: ready, retry, failed. */
  readonly receipts: Counter<'outcome'>;

  /** How long rendering + uploading one PDF takes. */
  readonly receiptDuration: Histogram<string>;

  /** Receipts queued and not yet made. Should drain, not accumulate. */
  readonly receiptBacklog: Gauge<string>;

  /*
   * M04's four, added in P4.8's audit.
   *
   * `M04-payments-ii.md` §Observability asks for "bills paid, payout batch
   * throughput, remittance latency, savings accrual job health" and none of the
   * four existed — the module has shipped six chunks of money-moving code with
   * the Phase-3 metric set. Added together rather than only the savings one,
   * because three of them are a single counter at a single call site and
   * leaving them would mean writing this same paragraph again at P4.12.
   */

  /** Bills paid, by category and outcome. The M04 headline number. */
  readonly billsPaid: Counter<'category' | 'outcome'>;

  /** Payout *items* completed, by outcome — batch throughput is their rate. */
  readonly payoutItems: Counter<'outcome'>;

  /**
   * Time from funding a remittance to a terminal state, by corridor.
   *
   * Buckets run to a day: a corridor is minutes when healthy and hours when a
   * partner is down, and the whole point of the metric is telling those apart.
   */
  readonly remittanceLatency: Histogram<'corridor' | 'outcome'>;

  /**
   * Accrual passes, by outcome. The health signal for a job that pays people.
   *
   * A savings accrual job that stops produces **no errors at all** — the same
   * silence `scheduledBacklog` exists for. Nobody notices profit that did not
   * arrive, because there is nothing to see.
   */
  readonly savingsAccruals: Counter<'outcome'>;

  /** How long one accrual pass takes. Rising means catch-up work is piling up. */
  readonly savingsAccrualDuration: Histogram<string>;

  /**
   * Term deposits owed at least one day of profit right now.
   *
   * Should sit near zero between ticks. A floor that never returns to zero is
   * the shape of a worker that is behind or has quietly died, and it is the one
   * number that distinguishes "nothing to do" from "not running".
   */
  readonly savingsAccrualBacklog: Gauge<string>;

  constructor(metrics: MetricsService) {
    const registers = [metrics.registry];

    this.payments = new Counter({
      name: 'finfusion_payments_total',
      help: 'Payments attempted, by asset, kind and final status.',
      labelNames: ['asset', 'kind', 'status'] as const,
      registers,
    });

    this.sendDuration = new Histogram({
      name: 'finfusion_payment_send_duration_seconds',
      help: 'End-to-end duration of a send, from request to settled or failed.',
      labelNames: ['kind'] as const,
      // Centred on the 200ms budget so the interesting bucket boundaries are
      // near the number that matters, not spread evenly across a log scale.
      buckets: [0.05, 0.1, 0.2, 0.5, 1, 2, 5],
      registers,
    });

    this.transferTransitions = new Counter({
      name: 'finfusion_transfer_transitions_total',
      help: 'Bank transfer state transitions, by rail and destination state.',
      labelNames: ['rail', 'to'] as const,
      registers,
    });

    this.railLatency = new Histogram({
      name: 'finfusion_transfer_settlement_seconds',
      help: 'Time from initiation to a terminal state, by rail and outcome.',
      labelNames: ['rail', 'outcome'] as const,
      buckets: [1, 5, 15, 60, 300, 900, 3600],
      registers,
    });

    this.linkPayments = new Counter({
      name: 'finfusion_link_payments_total',
      help: 'Payments made against a payment link, split by guest or signed-in.',
      labelNames: ['guest'] as const,
      registers,
    });

    this.refusals = new Counter({
      name: 'finfusion_payment_refusals_total',
      help: 'Payments refused before any money moved, by reason.',
      labelNames: ['reason'] as const,
      registers,
    });

    this.transfersInFlight = new Gauge({
      name: 'finfusion_transfers_in_flight',
      help: 'Bank transfers not yet in a terminal state.',
      registers,
    });

    this.scheduledBacklog = new Gauge({
      name: 'finfusion_scheduled_backlog',
      help: 'Active schedules past their due time and not yet run.',
      registers,
    });

    this.receipts = new Counter({
      name: 'finfusion_receipts_total',
      help: 'Receipt generation attempts, by outcome.',
      labelNames: ['outcome'] as const,
      registers,
    });

    this.receiptDuration = new Histogram({
      name: 'finfusion_receipt_generation_seconds',
      help: 'Time to render a receipt PDF and upload it to object storage.',
      // Sub-second when healthy; the long tail is object storage, not rendering.
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
      registers,
    });

    this.receiptBacklog = new Gauge({
      name: 'finfusion_receipt_backlog',
      help: 'Receipts queued and not yet generated.',
      registers,
    });

    this.billsPaid = new Counter({
      name: 'finfusion_bills_paid_total',
      help: 'Bill payment attempts, by biller category and outcome.',
      labelNames: ['category', 'outcome'] as const,
      registers,
    });

    this.payoutItems = new Counter({
      name: 'finfusion_payout_items_total',
      help: 'Payout items reaching a terminal state, by outcome. Batch throughput is the rate of this.',
      labelNames: ['outcome'] as const,
      registers,
    });

    this.remittanceLatency = new Histogram({
      name: 'finfusion_remittance_duration_seconds',
      help: 'Time from funding a remittance to a terminal state, by corridor.',
      labelNames: ['corridor', 'outcome'] as const,
      // Minutes when healthy, hours when a partner is down. The buckets have to
      // span both or the metric cannot tell them apart.
      buckets: [10, 60, 300, 900, 3600, 14_400, 86_400],
      registers,
    });

    this.savingsAccruals = new Counter({
      name: 'finfusion_savings_accruals_total',
      help: 'Savings accrual passes, by outcome.',
      labelNames: ['outcome'] as const,
      registers,
    });

    this.savingsAccrualDuration = new Histogram({
      name: 'finfusion_savings_accrual_duration_seconds',
      help: 'Time for one accrual pass over every open term deposit.',
      // One posting per day per pocket, so a catch-up pass is legitimately slow.
      buckets: [0.05, 0.25, 1, 5, 15, 60],
      registers,
    });

    this.savingsAccrualBacklog = new Gauge({
      name: 'finfusion_savings_accrual_backlog',
      help: 'Term deposits currently owed at least one day of profit.',
      registers,
    });
  }

  /**
   * Times an accrual pass and records how it ended.
   *
   * Wrapped rather than called at three sites, for the reason `timeSend` is:
   * the `finally` is what guarantees a pass that throws still leaves a data
   * point. A job whose failures are invisible is exactly the failure this
   * metric exists to catch.
   */
  async timeAccrual<T>(run: () => Promise<T>): Promise<T> {
    const stop = this.savingsAccrualDuration.startTimer();
    try {
      const out = await run();
      this.savingsAccruals.inc({ outcome: 'ok' });
      return out;
    } catch (e) {
      this.savingsAccruals.inc({ outcome: 'failed' });
      throw e;
    } finally {
      stop();
    }
  }

  /** Times a send and records its outcome, whichever way it goes. */
  async timeSend<T>(kind: string, asset: string, run: () => Promise<T>): Promise<T> {
    const stop = this.sendDuration.startTimer({ kind });
    try {
      const result = await run();
      this.payments.inc({ asset, kind, status: 'settled' });
      return result;
    } catch (e) {
      // Failures are counted too. A latency histogram that only sees successes
      // looks healthiest exactly when everything is failing fast.
      this.payments.inc({ asset, kind, status: 'failed' });
      throw e;
    } finally {
      stop();
    }
  }
}
