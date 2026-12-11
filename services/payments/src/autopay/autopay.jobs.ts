import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { AutopayService } from './autopay.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

const TICK_MS = Number(process.env.AUTOPAY_TICK_MS ?? 30_000);

/**
 * A Postgres advisory-lock key, chosen once and never reused.
 *
 * Distinct from the scheduler's: the two jobs are independent and one holding
 * the other's lock would serialise them for no reason.
 */
const LEADER_LOCK_KEY = 0xf1f04a04; // "FinFusion autopay", arbitrary but fixed

/**
 * Runs due auto-pay rules and sends bill reminders.
 *
 * ## Leader election is an optimisation, not the correctness mechanism
 *
 * Worth restating because it is easy to believe the opposite, and the same
 * caveat sits on `SchedulerJobs`. Exactly-once comes from
 * `UNIQUE (rule_id, period)` on the run log and from the ledger's
 * `bill:<billId>` key: two runners racing on the same due rule both try to
 * claim the period, one wins the insert and the other reads the winner's row.
 * That holds whether or not anybody holds a lock.
 *
 * The advisory lock exists so N instances do not all wake up, query the same
 * due rules and lose the same races — wasted work, not double payments. If it
 * were removed the system would still pay each period once; it would just work
 * harder.
 *
 * ## Why the tick is slower than the scheduler's
 *
 * Bills are a daily-scale process: a rule pays a few days before a due date
 * that moves once a month. Polling every five seconds would be five seconds of
 * database work per instance to discover, almost always, that there is nothing
 * to do. Thirty is still far finer than the resolution of anything it decides.
 */
@Injectable()
export class AutopayJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutopayJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly autopay: AutopayService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    // Never overlap: a slow tick that overruns its interval would stack ticks
    // and make contention worse exactly when things are slow.
    if (this.running) return;
    this.running = true;

    let holdsLock = false;
    try {
      holdsLock = await this.acquireLeadership();
      if (!holdsLock) return;

      const { paid, skipped, failed } = await this.autopay.runDue();
      if (paid || skipped || failed) {
        this.logger.log(`autopay: ${paid} paid, ${skipped} skipped, ${failed} failed`);
      }

      // Reminders run under the same leadership, after payments. Ordering
      // matters: a rule that has just paid a bill means there is nothing to
      // remind anyone about, and doing it the other way round would send a
      // reminder moments before the payment it was warning about.
      const reminded = await this.autopay.sendDueReminders();
      if (reminded) this.logger.log(`autopay: ${reminded} bill reminders sent`);
    } catch (e) {
      // Swallowed on purpose: an unhandled rejection here would take the
      // interval down with it and every rule would silently stop.
      this.logger.warn(`autopay tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.releaseLeadership().catch(() => undefined);
      this.running = false;
    }
  }

  private async acquireLeadership(): Promise<boolean> {
    return this.lock.tryAcquire();
  }

  private async releaseLeadership(): Promise<void> {
    await this.lock.release();
  }
}
