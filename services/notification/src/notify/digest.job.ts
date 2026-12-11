import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type NotifyDb } from '../db/db.module.js';
import { NotificationService } from './notification.service.js';

const LEADER_LOCK_KEY = 0x0101_0003;

/**
 * The digest scheduler (M01 §4), added in the Phase 0–7 audit: every few
 * minutes, the people whose digest hour it is get their summary. Once a day
 * each — `last_digest_at` remembers — and one instance at a time.
 */
@Injectable()
export class DigestJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DigestJob.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);
  private readonly enabled = process.env.NOTIFY_JOBS_ENABLED !== 'false';
  private readonly tickMs = Number(process.env.NOTIFY_DIGEST_TICK_MS ?? 5 * 60_000);

  constructor(
    @Inject(DB) private readonly handle: NotifyDb,
    private readonly notify: NotificationService,
  ) {}

  onModuleInit(): void {
    if (!this.enabled) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()): Promise<number | null> {
    if (this.running) return null;
    this.running = true;
    let holdsLock = false;
    try {
      holdsLock = await this.lock.tryAcquire();
      if (!holdsLock) return null;
      const sent = await this.notify.sendDigests(now);
      if (sent) this.logger.log(`daily digest sent to ${sent} people`);
      return sent;
    } catch (e) {
      this.logger.warn(`digest failed: ${(e as Error).message}`);
      return null;
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }
}
