import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type EngagementDb } from '../db/db.module.js';
import { loadEngagementEnv } from '../config/env.js';
import { LoansService } from '../loans/loans.service.js';

const LEADER_LOCK_KEY = 0x0707_0004;

/**
 * The loans worker, on the sandbox clock: posts disbursements and repayments an
 * outage left pending (their own keys), marks installments past their date
 * overdue with the late fee, and writes off loans thirty days past due (S41).
 */
@Injectable()
export class LoansJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LoansJob.name);
  private readonly env = loadEngagementEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly loans: LoansService,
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
      const posted = await this.loans.reconcile(now);
      const overdue = await this.loans.markOverdue(now);
      const defaulted = await this.loans.defaultDue(now);
      if (posted || overdue || defaulted) this.logger.log(`loans: ${posted} posted, ${overdue} installments overdue, ${defaulted} defaulted`);
      await this.loans.refreshGauges();
    } catch (e) {
      this.logger.warn(`loans tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
