import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type EngagementDb } from '../db/db.module.js';
import { loadEngagementEnv } from '../config/env.js';
import { AgentsService } from '../agents/agents.service.js';
import { CashService } from '../agents/cash.service.js';
import { IdempotencyService } from '../common/idempotency.service.js';

const LEADER_LOCK_KEY = 0x0707_0002;
/** Gauges are a few ledger reads per agent; once a minute is plenty for a dashboard. */
const GAUGE_EVERY_MS = 60_000;

/**
 * The agent network's worker: ends cash operations whose code was never
 * entered, finishes money operations an outage left `pending` (re-posted with
 * their own key, so never twice), tells payments what it has not yet heard
 * (the customer's feed, a cash-out's hold), keeps the float-health gauges
 * current, and drops idempotency answers past retention.
 * The leader lock only saves duplicate work — every posting is keyed by its row.
 */
@Injectable()
export class AgentsJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentsJob.name);
  private readonly env = loadEngagementEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastGauges = 0;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly agents: AgentsService,
    private readonly cash: CashService,
    private readonly idempotency: IdempotencyService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.env.ENGAGEMENT_TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    let holdsLock = false;
    try {
      holdsLock = await this.lock.tryAcquire();
      if (!holdsLock) return;
      const expired = await this.cash.expireCodes(now);
      if (expired) this.logger.log(`agents: ${expired} cash operations expired waiting for a code`);
      const done = await this.agents.reconcile(now, (row) => this.agents.rebuildEntry(row));
      if (done) this.logger.log(`agents: ${done} pending operations completed`);
      const told = await this.cash.syncFeed(now);
      if (told) this.logger.log(`agents: payments told about ${told} cash operations`);
      if (now.getTime() - this.lastGauges >= GAUGE_EVERY_MS) {
        this.lastGauges = now.getTime();
        await this.agents.refreshGauges();
        await this.idempotency.sweep(now);
      }
    } catch (e) {
      this.logger.warn(`agents tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
