import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { PayoutsService } from './payouts.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

/**
 * Two seconds.
 *
 * The shortest tick of any job here, because this one has a person watching a
 * progress bar. A 10,000-row batch at 50 items a chunk is 200 chunks; at two
 * seconds that is a run somebody can sit through, and screen 47's counts move
 * often enough to look alive.
 */
const TICK_MS = Number(process.env.PAYOUT_TICK_MS ?? 2_000);

/** Distinct from the other five, so the jobs never serialise behind each other. */
const LEADER_LOCK_KEY = 0xf1f07a01; // "FinFusion payouts", arbitrary but fixed

/**
 * Runs queued payout batches.
 *
 * ## The lock is an optimisation; the keys are the correctness
 *
 * As with every other job in this service. Two instances ticking at once would
 * both read the same pending items, but every payment an item makes is keyed
 * `payout:<batchId>:<rowNumber>` — derived from the uploaded row, per §3d — so
 * the ledger accepts each exactly once no matter who asks. The lock only stops
 * N instances doing the same futile work.
 *
 * That property is what makes the whole feature safe: it is also why re-running
 * a partially failed batch retries only what did not post, and why re-uploading
 * the same file cannot pay anybody twice.
 *
 * ## Why it does not sweep at boot
 *
 * Deliberate, and different from the voucher job. A queued batch is money about
 * to leave somebody's account; starting one within milliseconds of a process
 * coming up — possibly mid-deployment, possibly one of several instances
 * racing — is the wrong instinct. The first tick is two seconds away and that
 * is soon enough.
 */
@Injectable()
export class PayoutsJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PayoutsJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly payouts: PayoutsService,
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
      holdsLock = await this.acquire();
      if (!holdsLock) return;

      const { batches, paid, failed } = await this.payouts.runDue();
      if (paid || failed) {
        this.logger.log(`payouts: ${paid} paid, ${failed} failed across ${batches} batch(es)`);
      }
    } catch (e) {
      // Swallowed: an unhandled rejection here would take the interval down
      // with it and every queued batch would silently stop.
      this.logger.warn(`payout tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.release().catch(() => undefined);
      this.running = false;
    }
  }

  private async acquire(): Promise<boolean> {
    return this.lock.tryAcquire();
  }

  private async release(): Promise<void> {
    await this.lock.release();
  }
}
