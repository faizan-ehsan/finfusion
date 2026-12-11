import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { DisputesService } from '../disputes/disputes.service.js';

const LEADER_LOCK_KEY = 0x0606_0008;

/**
 * The disputes clock (P06 "open → evidence → review → resolved"): a business
 * that never answered loses at its evidence deadline; one that answered and did
 * not submit is submitted as it stands; a freeze, release or repayment
 * interrupted between the row and the ledger is resumed; and the aging gauges
 * (M06 §9) are refreshed. Every money step is keyed by its dispute, so the
 * leader lock only saves duplicate work.
 */
@Injectable()
export class DisputesJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DisputesJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly disputes: DisputesService,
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
      const r = await this.disputes.runDue(new Date());
      if (r.expired || r.submitted || r.resumed) {
        this.logger.log(`disputes: ${r.expired} lost at their deadline, ${r.submitted} submitted at their deadline, ${r.resumed} money steps resumed`);
      }
    } catch (e) {
      this.logger.warn(`disputes tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
