import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { AcquiringService } from '../acquiring/acquiring.service.js';
import { RefundsService } from '../acquiring/refunds.service.js';
import { CheckoutSessionsService } from '../acquiring/sessions.service.js';
import { ApiIdempotencyService } from '../acquiring/idempotency.service.js';

const LEADER_LOCK_KEY = 0x0606_0003;

/**
 * The acquiring engine's clock: expires sessions nobody paid, and finishes
 * whatever a timeout left uncertain — a ledger entry, a capture, a card refund,
 * a line in the customer's feed — by asking again with the same idempotency
 * key (`AcquiringService.reconcile`, `RefundsService.reconcile`).
 *
 * The lock keeps several instances from doing the same work; correctness does
 * not depend on it, because every step below is conditional on the state it
 * read and idempotent on its key.
 */
@Injectable()
export class AcquiringJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AcquiringJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly acquiring: AcquiringService,
    private readonly refunds: RefundsService,
    private readonly sessions: CheckoutSessionsService,
    private readonly idempotency: ApiIdempotencyService,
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
      const out = await this.runOnce();
      if (out.expired || out.payments || out.refunds) {
        this.logger.log(`acquiring: ${out.expired} sessions expired, ${out.payments} payments and ${out.refunds} refunds resumed`);
      }
    } catch (e) {
      this.logger.warn(`acquiring tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  /** One pass. Public so the integration suite can drive it without a timer. */
  async runOnce(now = new Date()) {
    const expired = await this.sessions.expireDue(now);
    const payments = (await this.acquiring.reconcile(now)).resumed;
    const refunds = (await this.refunds.reconcile(now)).resumed;
    await this.idempotency.sweep(now);
    return { expired, payments, refunds };
  }
}
