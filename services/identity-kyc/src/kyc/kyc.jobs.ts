import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type KycDb } from '../db/db.module.js';
import { kycCases } from '../db/schema.js';
import { loadKycEnv } from '../config/env.js';
import { KycService } from './kyc.service.js';

const LEADER_LOCK_KEY = 0x0101_0002;

/**
 * The identity service's background work (M01 §4 "KYC SLA reminders"), added
 * in the Phase 0–7 audit:
 *
 *  - once at start-up, OCR fields stored before encryption are sealed;
 *  - every tick, a case that has waited longer than `KYC_REVIEW_SLA_HOURS`
 *    for a reviewer is marked, logged, and each reviewer on
 *    `PLATFORM_REVIEWER_IDS` gets an in-app notice. Once per case: the queue
 *    shows the age from then on.
 */
@Injectable()
export class KycJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KycJobs.name);
  private readonly env = loadKycEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: KycDb,
    private readonly kyc: KycService,
  ) {}

  onModuleInit(): void {
    if (!this.env.KYC_JOBS_ENABLED) return;
    void this.kyc
      .sealLegacyExtracted()
      .then((n) => n && this.logger.log(`sealed the OCR fields of ${n} documents stored before encryption`))
      .catch((e: unknown) => this.logger.warn(`sealing legacy OCR fields failed: ${(e as Error).message}`));
    this.timer = setInterval(() => void this.tick(), this.env.KYC_JOB_TICK_MS);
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
      return await this.remindOverdue(now);
    } catch (e) {
      this.logger.warn(`kyc reminders failed: ${(e as Error).message}`);
      return null;
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  /** Marks every newly overdue case and tells the reviewers. Returns how many. */
  async remindOverdue(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.env.KYC_REVIEW_SLA_HOURS * 3_600_000);
    const overdue = await this.handle.db
      .update(kycCases)
      .set({ slaRemindedAt: now })
      .where(and(eq(kycCases.status, 'in_review'), lt(kycCases.submittedAt, cutoff), isNull(kycCases.slaRemindedAt)))
      .returning({ id: kycCases.id, type: kycCases.type, submittedAt: kycCases.submittedAt });
    if (overdue.length === 0) return 0;
    this.logger.warn(`${overdue.length} identity case(s) past the ${this.env.KYC_REVIEW_SLA_HOURS} h review deadline`);
    for (const reviewer of this.env.PLATFORM_REVIEWER_IDS) {
      await this.notify(reviewer, overdue.length);
    }
    return overdue.length;
  }

  private async notify(userId: string, count: number): Promise<void> {
    try {
      const res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
        body: JSON.stringify({
          userId,
          templateKey: 'kyc.review_overdue',
          vars: { count: String(count), hours: String(this.env.KYC_REVIEW_SLA_HOURS) },
        }),
      });
      if (!res.ok) this.logger.warn(`reviewer notice HTTP ${res.status}`);
    } catch (e) {
      this.logger.warn(`reviewer notice failed: ${(e as Error).message}`);
    }
  }
}
