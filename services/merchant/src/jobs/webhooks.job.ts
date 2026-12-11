import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { WebhookDispatcher } from '../webhooks/webhook-dispatcher.js';

const LEADER_LOCK_KEY = 0x0606_0004;

/**
 * The webhook clock: fan new events out, send what is due, and once a minute
 * sweep old deliveries and refresh the gauges.
 *
 * On its own interval (`MERCHANT_WEBHOOK_TICK_MS`, one second) rather than the
 * acquiring job's five: a merchant's `payment.succeeded` is what ships their
 * order, and five seconds of nothing after a customer pays is the gap that makes
 * people poll. An idle tick is two index-only queries.
 *
 * The lock keeps instances from duplicating the work; correctness does not need
 * it — a delivery is claimed with `SKIP LOCKED` before it is sent.
 */
@Injectable()
export class WebhooksJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhooksJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastSweep = 0;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly dispatcher: WebhookDispatcher,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.env.MERCHANT_WEBHOOK_TICK_MS);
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
      if (out.deliveries || out.succeeded || out.failed || out.dead) {
        this.logger.log(
          `webhooks: ${out.deliveries} queued, ${out.succeeded} delivered, ${out.failed} to retry, ${out.dead} dead-lettered`,
        );
      }
    } catch (e) {
      this.logger.warn(`webhook tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  /** One pass. Public so the integration suite can drive it without a timer. */
  async runOnce(now = new Date()) {
    const fan = await this.dispatcher.fanOut(now);
    const sent = await this.dispatcher.dispatchDue(now);
    if (now.getTime() - this.lastSweep >= 60_000) {
      this.lastSweep = now.getTime();
      await this.dispatcher.sweep(now);
      await this.dispatcher.refreshGauges();
    }
    return { events: fan.events, deliveries: fan.deliveries, ...sent };
  }
}
