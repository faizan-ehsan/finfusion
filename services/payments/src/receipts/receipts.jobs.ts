import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { ReceiptsService } from './receipts.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

const TICK_MS = Number(process.env.RECEIPT_TICK_MS ?? 3_000);

/**
 * Advisory-lock key for the receipt worker. Distinct from the scheduler's, so
 * one leader election cannot starve the other — a single shared lock would mean
 * whichever instance won it did *both* jobs while the rest did nothing.
 */
const LEADER_LOCK_KEY = 0xf1f0_8ecc;

/**
 * Renders queued receipts in the background (M03 §4 "PDF generation worker").
 *
 * Unlike the scheduler, exactly-once is not a correctness requirement here:
 * rendering the same receipt twice produces byte-identical output to the same
 * key, so a duplicate is wasted work rather than a wrong outcome. The lock is
 * purely about not doing that work N times.
 */
@Injectable()
export class ReceiptJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReceiptJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly receipts: ReceiptsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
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

      const { generated, failed } = await this.receipts.generateDue();
      if (generated || failed) {
        this.logger.log(`receipts: ${generated} generated, ${failed} failed`);
      }
      await this.receipts.refreshBacklog();
    } catch (e) {
      // Swallowed: an unhandled rejection would take the interval down and
      // every future receipt with it, silently.
      this.logger.warn(`receipt tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) {
        await this.lock.release().catch(() => undefined);
      }
      this.running = false;
    }
  }
}
