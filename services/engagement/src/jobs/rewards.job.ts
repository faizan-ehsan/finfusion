import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type EngagementDb } from '../db/db.module.js';
import { loadEngagementEnv } from '../config/env.js';
import { RewardsService } from '../rewards/rewards.service.js';
import { ProgramsService } from '../rewards/programs.service.js';
import { RewardLedger } from '../rewards/reward-ledger.js';

const LEADER_LOCK_KEY = 0x0707_0003;

/**
 * The rewards worker: processes forwarded events whose processing an outage
 * interrupted, and posts grants and points an outage left pending — with their
 * own keys, so nothing is paid twice — writing the events the request path
 * would have written.
 */
@Injectable()
export class RewardsJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RewardsJob.name);
  private readonly env = loadEngagementEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly rewards: RewardsService,
    private readonly programs: ProgramsService,
    private readonly ledger: RewardLedger,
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
      const events = await this.rewards.retryEvents(now);
      if (events) this.logger.log(`rewards: ${events} events processed on retry`);
      const posted = await this.ledger.reconcile(now, async (exec, grant, campaign) => {
        await this.rewards.afterGrant(exec, grant, campaign);
        await this.programs.afterReconciledGrant(exec, grant);
      });
      if (posted) this.logger.log(`rewards: ${posted} pending grants or points posted`);
    } catch (e) {
      this.logger.warn(`rewards tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
