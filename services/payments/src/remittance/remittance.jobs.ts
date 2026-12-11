import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { RemittanceService } from './remittance.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

/**
 * Every fifteen seconds.
 *
 * Much shorter than the voucher sweep's hour, because somebody is *watching*
 * this one. Screen 44 is a tracking page a person refreshes while their family
 * waits for the money; a timeline that updates once an hour would show a
 * transfer sitting at "Sent to partner" long after the partner was done.
 */
const TICK_MS = Number(process.env.REMIT_TICK_MS ?? 15_000);

/** Distinct from the other four, so the jobs never serialise behind each other. */
const LEADER_LOCK_KEY = 0xf1f07811; // "FinFusion remittance", arbitrary but fixed

/**
 * Advances funded transfers through the corridor.
 *
 * ## The lock is an optimisation; the idempotency keys are the correctness
 *
 * As with the scheduler, auto-pay and vouchers. Two instances ticking at once
 * would both read the same due row, but every posting this job makes is keyed
 * on the remittance id — `remit:<id>:out`, `remit:<id>:in`, `remit:<id>:refund`
 * — so the ledger accepts each exactly once regardless of who asks. The lock
 * only stops N instances doing the same futile work.
 *
 * ## A missed tick costs nothing
 *
 * The query is "everything due", not "everything due since last time", so a
 * process that has been down catches up on its next tick rather than skipping
 * whatever passed while it was gone. That property is why `next_advance_at` is
 * a timestamp on the row rather than state held in this class.
 */
@Injectable()
export class RemittanceJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RemittanceJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly remit: RemittanceService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick();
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

      const { advanced, delivered, refunded } = await this.remit.advanceDue();
      if (advanced) {
        this.logger.log(
          `remittance: ${advanced} advanced, ${delivered} delivered, ${refunded} refunded`,
        );
      }
    } catch (e) {
      // Swallowed: an unhandled rejection here would take the interval down with
      // it, and every in-flight transfer would silently stop moving.
      this.logger.warn(`remittance tick failed: ${(e as Error).message}`);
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
