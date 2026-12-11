import { Injectable } from '@nestjs/common';
import { Counter, Gauge, MetricsService } from '@finfusion/platform';

/**
 * Money-Core business metrics (M02 §9). Registered on the platform registry so
 * they appear at GET /metrics alongside the RED HTTP metrics.
 *
 * `finfusion_ledger_imbalance_assets` is the alarm that matters: it MUST be 0.
 * Anything else means the ledger created or destroyed value.
 */
@Injectable()
export class MoneyMetrics {
  readonly postings: Counter<string>;
  readonly entries: Counter<string>;
  readonly imbalanceAssets: Gauge<string>;
  readonly invariantRuns: Counter<string>;
  readonly quotesIssued: Counter<string>;
  readonly quotesConverted: Counter<string>;
  readonly quotesExpired: Counter<string>;
  readonly demoFunded: Counter<string>;

  constructor(metrics: MetricsService) {
    const registers = [metrics.registry];

    this.entries = new Counter({
      name: 'finfusion_ledger_entries_total',
      help: 'Journal entries posted, by type',
      labelNames: ['type'],
      registers,
    });

    this.postings = new Counter({
      name: 'finfusion_ledger_postings_total',
      help: 'Individual debit/credit legs written, by asset and direction',
      labelNames: ['asset', 'direction'],
      registers,
    });

    this.imbalanceAssets = new Gauge({
      name: 'finfusion_ledger_imbalance_assets',
      help: 'Number of assets whose global DR/CR sum is non-zero. MUST be 0 — alarm if > 0.',
      registers,
    });

    this.invariantRuns = new Counter({
      name: 'finfusion_ledger_invariant_runs_total',
      help: 'Invariant job executions, by outcome',
      labelNames: ['result'],
      registers,
    });

    this.quotesIssued = new Counter({
      name: 'finfusion_fx_quotes_issued_total',
      help: 'FX quotes issued, by pair',
      labelNames: ['pair'],
      registers,
    });

    this.quotesConverted = new Counter({
      name: 'finfusion_fx_quotes_converted_total',
      help: 'FX quotes that resulted in a conversion, by pair',
      labelNames: ['pair'],
      registers,
    });

    this.quotesExpired = new Counter({
      name: 'finfusion_fx_quotes_expired_total',
      help: 'FX quotes garbage-collected after expiring unused',
      registers,
    });

    this.demoFunded = new Counter({
      name: 'finfusion_demo_funding_grants_total',
      help: 'Sandbox demo-funding grants issued, by asset',
      labelNames: ['asset'],
      registers,
    });

    this.imbalanceAssets.set(0);
  }
}
