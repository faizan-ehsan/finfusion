import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, MetricsService } from '@finfusion/platform';

/**
 * M07 §9 names three Grafana signals — **agent float health, cashback spend,
 * loan default rate** — and each has a series here, plus the outbox set every
 * service exports and the cash-in latency M07 §1 sets a budget for (<300 ms).
 *
 * Registered on `MetricsService.registry`, the one `/metrics` scrapes. Labels
 * stay bounded: never an agent id, a user id or an amount.
 */
@Injectable()
export class EngagementMetrics {
  /** Agents by application status. */
  readonly agents: Gauge<'status'>;
  /** Float health: approved agents whose float is below the low-float line, and the network's total float. */
  readonly agentsLowFloat: Gauge<string>;
  readonly agentFloatTotalRupees: Gauge<string>;
  /** Every agent money operation, by kind and outcome. */
  readonly agentOperations: Counter<'kind' | 'outcome'>;
  /** Cash-in / cash-out confirmation latency (M07 §1: cash-in < 300 ms). */
  readonly cashConfirmLatency: Histogram<'kind'>;

  /** Cashback spend, in rupees, by campaign kind. */
  readonly rewardsPaidRupees: Counter<'kind'>;
  readonly pointsEarned: Counter<string>;
  readonly pointsRedeemed: Counter<string>;

  /** Loans: disbursed, repaid, defaulted — the default rate is `defaulted / disbursed`. */
  readonly loans: Counter<'event'>;
  readonly loansOutstanding: Gauge<'state'>;

  /** Statements and letters made, by kind and by who asked: a person, or the monthly run (M07 §1). */
  readonly statements: Counter<'kind' | 'source'>;

  readonly outboxDelivered: Counter<'topic'>;
  readonly outboxFailures: Counter<'topic'>;
  readonly outboxPending: Gauge<string>;
  readonly outboxDeadLettered: Gauge<string>;

  constructor(metrics: MetricsService) {
    const registers = [metrics.registry];

    this.statements = new Counter({
      name: 'finfusion_engagement_statements_total',
      help: 'Statements and letters made, by kind (monthly, tax_summary, proof_of_funds) and source (request, monthly_run)',
      labelNames: ['kind', 'source'] as const,
      registers,
    });
    this.agents = new Gauge({
      name: 'finfusion_engagement_agents',
      help: 'Agents by application status',
      labelNames: ['status'] as const,
      registers,
    });
    this.agentsLowFloat = new Gauge({
      name: 'finfusion_engagement_agents_low_float',
      help: 'Approved agents whose float is below Rs 5,000 — they cannot serve a cash-in of any size',
      registers,
    });
    this.agentFloatTotalRupees = new Gauge({
      name: 'finfusion_engagement_agent_float_total_rupees',
      help: 'Total float across approved agents, in rupees',
      registers,
    });
    this.agentOperations = new Counter({
      name: 'finfusion_engagement_agent_operations_total',
      help: 'Agent money operations by kind (float_topup, float_distribute, float_recall, cash_in, cash_out, settlement) and outcome',
      labelNames: ['kind', 'outcome'] as const,
      registers,
    });
    this.cashConfirmLatency = new Histogram({
      name: 'finfusion_engagement_cash_confirm_seconds',
      help: 'Cash-in / cash-out confirmation latency, from code check to posted (M07 budget: 300 ms)',
      labelNames: ['kind'] as const,
      buckets: [0.025, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 1, 2],
      registers,
    });

    this.rewardsPaidRupees = new Counter({
      name: 'finfusion_engagement_rewards_paid_rupees_total',
      help: 'Rewards paid in money, in rupees, by kind (cashback, referral, promo, mission, points)',
      labelNames: ['kind'] as const,
      registers,
    });
    this.pointsEarned = new Counter({ name: 'finfusion_engagement_points_earned_total', help: 'Loyalty points earned', registers });
    this.pointsRedeemed = new Counter({ name: 'finfusion_engagement_points_redeemed_total', help: 'Loyalty points redeemed', registers });

    this.loans = new Counter({
      name: 'finfusion_engagement_loans_total',
      help: 'Nano-loan events: disbursed, repaid (closed), defaulted, recovered',
      labelNames: ['event'] as const,
      registers,
    });
    this.loansOutstanding = new Gauge({
      name: 'finfusion_engagement_loans_open',
      help: 'Open nano-loans by state (active, overdue, defaulted)',
      labelNames: ['state'] as const,
      registers,
    });

    this.outboxDelivered = new Counter({
      name: 'finfusion_engagement_outbox_delivered_total',
      help: 'Engagement outbox events delivered to the notification service',
      labelNames: ['topic'] as const,
      registers,
    });
    this.outboxFailures = new Counter({
      name: 'finfusion_engagement_outbox_delivery_failures_total',
      help: 'Engagement outbox delivery attempts that failed',
      labelNames: ['topic'] as const,
      registers,
    });
    this.outboxPending = new Gauge({ name: 'finfusion_engagement_outbox_pending', help: 'Engagement outbox rows waiting to be delivered', registers });
    this.outboxDeadLettered = new Gauge({
      name: 'finfusion_engagement_outbox_dead_lettered',
      help: 'Engagement outbox rows that exhausted their attempts',
      registers,
    });
  }
}
