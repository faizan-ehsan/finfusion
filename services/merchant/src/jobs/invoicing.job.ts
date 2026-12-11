import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { InvoicesService } from '../invoicing/invoices.service.js';

const LEADER_LOCK_KEY = 0x0606_0005;

/**
 * The invoicing clock: marks invoices overdue and sends the scheduled
 * reminders (`InvoicesService.runSchedule`). Every step is conditional on the
 * row it read, so the lock only saves duplicate work; it is not what keeps a
 * customer from getting the same reminder twice.
 */
@Injectable()
export class InvoicingJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InvoicingJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly invoices: InvoicesService,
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
      const out = await this.invoices.runSchedule(new Date());
      if (out.overdue || out.reminders) this.logger.log(`invoicing: ${out.overdue} overdue, ${out.reminders} reminders sent`);
    } catch (e) {
      this.logger.warn(`invoicing tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
