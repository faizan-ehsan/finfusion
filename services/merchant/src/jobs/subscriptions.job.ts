import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.js';

const LEADER_LOCK_KEY = 0x0606_0006;

/**
 * The subscription billing clock (M06 "billing-cycle runner", P06 "settlement
 * + dunning as scheduled jobs"): lapses subscriptions nobody started, gives
 * trial-ending notice, and bills trial ends, renewals and retries
 * (`SubscriptionsService.runBilling`). Each subscription is claimed with a
 * lease before it is charged, so the leader lock only saves duplicate work; it
 * is not what keeps a customer from being charged twice.
 */
@Injectable()
export class SubscriptionsJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SubscriptionsJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly subs: SubscriptionsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.env.MERCHANT_TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let holdsLock = false;
    try {
      holdsLock = await this.lock.tryAcquire();
      if (!holdsLock) return;
      const out = await this.subs.runBilling(new Date());
      if (out.expired || out.notices || out.billed) {
        this.logger.log(`subscriptions: ${out.billed} billed, ${out.notices} trial notices, ${out.expired} lapsed`);
      }
    } catch (e) {
      this.logger.warn(`subscriptions tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
