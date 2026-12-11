import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { SettlementService } from '../settlement/settlement.service.js';
import { WithdrawalsService } from '../settlement/withdrawals.service.js';

const LEADER_LOCK_KEY = 0x0606_0007;

/**
 * The settlement scheduler (M06 "T+n scheduler"; P06 "settlement + dunning as
 * scheduled jobs"): today's run for every business with something due, runs
 * still waiting on the ledger, and withdrawals whose entry or feed line is
 * owed. The leader lock only saves duplicate work — a run is unique per
 * business, currency and day in the database, and every posting is keyed by
 * its row, so two schedulers could not settle anything twice.
 */
@Injectable()
export class SettlementJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SettlementJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly settlement: SettlementService,
    private readonly withdrawals: WithdrawalsService,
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
      const now = new Date();
      const runs = await this.settlement.runDue(now);
      const w = await this.withdrawals.reconcile(now);
      if (runs.built || runs.resumed || w.resumed) {
        this.logger.log(`settlement: ${runs.built} runs built, ${runs.completed} completed, ${runs.resumed} resumed; ${w.resumed} withdrawals resumed`);
      }
    } catch (e) {
      this.logger.warn(`settlement tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
