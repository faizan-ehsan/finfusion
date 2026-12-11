import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { SavingsService } from './savings.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

/**
 * Ten minutes.
 *
 * Longer than every other job here, and that is right rather than lazy. Both of
 * this worker's tasks are keyed on a *date*: accrual credits whole days, and
 * auto-save runs daily at the fastest. Ticking every second would ask the same
 * question six hundred times to get the same answer.
 *
 * Ten minutes also bounds how stale a matured deposit's status can be, which is
 * the only thing here a person might be waiting to see.
 */
const TICK_MS = Number(process.env.SAVINGS_TICK_MS ?? 600_000);

/** Distinct from the other six, so the jobs never serialise behind each other. */
const LEADER_LOCK_KEY = 0xf1f05a71; // "FinFusion savings", arbitrary but fixed

/**
 * Accrues profit and runs auto-save.
 *
 * ## The lock is an optimisation; the keys are the correctness
 *
 * As everywhere else in this service. Two instances ticking at once would both
 * read the same due rules, but every posting is keyed —
 * `accrual:<pocketId>:<periodKey>` and `autosave:<ruleId>:<periodKey>` — so the
 * ledger accepts each exactly once regardless of who asks.
 *
 * Both keys carry a **period** rather than a timestamp or a counter, which is
 * what makes a missed tick harmless and a doubled tick free: the same day
 * produces the same key, and a day that was missed is caught up under its own
 * key rather than folded into today's.
 *
 * ## It sweeps at boot, unlike the payout worker
 *
 * Deliberate, and the opposite call from P4.7's. A queued payout is money about
 * to leave somebody's account and starting one mid-deployment is the wrong
 * instinct. Accrual is the reverse: it credits money *to* users, it is bounded
 * by the period key, and a process that has been down over a weekend should
 * catch the days up as soon as it can rather than leave people short until the
 * next tick.
 */
@Injectable()
export class SavingsJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SavingsJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly savings: SavingsService,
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

      const accrual = await this.savings.runAccrual();
      const auto = await this.savings.runAutoSave();

      if (accrual.pockets || auto.saved) {
        this.logger.log(
          `savings: profit credited to ${accrual.pockets} deposit(s), ` +
            `${auto.saved} auto-save(s) run (${auto.skipped} skipped)`,
        );
      }
    } catch (e) {
      // Swallowed: an unhandled rejection here would take the interval down
      // with it, and profit would silently stop accruing.
      this.logger.warn(`savings tick failed: ${(e as Error).message}`);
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
