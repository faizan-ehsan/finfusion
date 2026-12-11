import {
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
  type OnModuleDestroy,
} from '@nestjs/common';
import { LedgerService } from './ledger.service.js';
import { MoneyMetrics } from './money.metrics.js';
import { loadMoneyEnv } from '../config/env.js';
import { DB, type MoneyDb } from '../db/db.module.js';
import { outbox } from '../db/schema.js';
import { TOPICS, envelope } from '../events/envelope.js';

/**
 * Scheduled global-balance assertion: for every asset the signed sum of all
 * postings must be exactly zero. Any drift is a critical alarm — it means the
 * ledger produced value from nothing (or destroyed it).
 */
@Injectable()
export class InvariantService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InvariantService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  public lastResult: { ok: boolean; checkedAt: string; drift: unknown[] } = {
    ok: true,
    checkedAt: new Date(0).toISOString(),
    drift: [],
  };

  constructor(
    private readonly ledger: LedgerService,
    private readonly metrics: MoneyMetrics,
    @Inject(DB) private readonly handle: MoneyDb,
  ) {}

  private get db() {
    return this.handle.db;
  }

  onModuleInit(): void {
    const env = loadMoneyEnv();
    this.timer = setInterval(() => {
      void this.run();
    }, env.INVARIANT_INTERVAL_SECONDS * 1000);
    // First check shortly after boot (migrations settle first).
    setTimeout(() => void this.run(), 5000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async run(): Promise<void> {
    try {
      const { ok, drift } = await this.ledger.checkInvariant();
      this.lastResult = { ok, checkedAt: new Date().toISOString(), drift };
      // The alarm metric: MUST stay at 0 (M02 §9).
      this.metrics.imbalanceAssets.set(drift.length);
      this.metrics.invariantRuns.inc({ result: ok ? 'ok' : 'imbalance' });
      if (ok) {
        this.logger.debug('invariant OK — ledger globally balanced');
      } else {
        // The catalogue defines `ledger.invariant.breached` as an alarm event.
        // Drift means the ledger created or destroyed value: log loudly, and
        // emit so downstream (ops, compliance, reporting) hears about it rather
        // than relying on someone watching a Grafana panel.
        this.logger.error(
          `LEDGER IMBALANCE — ${drift.length} asset(s) drifted: ${JSON.stringify(drift)}`,
        );
        await this.db.insert(outbox).values({
          topic: TOPICS.ledgerInvariantBreached,
          payload: envelope({
            type: TOPICS.ledgerInvariantBreached,
            aggregateId: 'ledger',
            actor: 'invariant-job',
            payload: { checkedAt: this.lastResult.checkedAt, drift },
          }),
        });
      }
    } catch (e) {
      this.metrics.invariantRuns.inc({ result: 'error' });
      this.logger.warn(`invariant check failed to run: ${String(e)}`);
    }
  }
}
