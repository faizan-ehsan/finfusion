import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { SchedulesService } from './schedules.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

const TICK_MS = Number(process.env.SCHEDULER_TICK_MS ?? 5_000);

/**
 * A Postgres advisory-lock key, chosen once and never reused.
 *
 * Session-scoped rather than transaction-scoped: the lock is held for the whole
 * tick and released explicitly, so a leader that dies mid-tick loses it when
 * its connection closes and another instance picks up on the next round.
 */
const LEADER_LOCK_KEY = 0xf1f05307; // "FinFusion scheduler", arbitrary but fixed

/**
 * Runs due schedules (P03: "scheduler leader-elected").
 *
 * ## Leader election is an optimisation, not the correctness mechanism
 *
 * Worth being precise, because it is easy to believe the opposite. Exactly-once
 * comes from the unique index on `(schedule_id, occurrence)`: two executors
 * racing on the same due schedule both try to claim it, one wins the insert and
 * the other gets a constraint violation. That holds whether or not anybody
 * holds a lock.
 *
 * The advisory lock exists so that N instances do not all wake up, query the
 * same due rows and lose the same races — wasted queries and wasted ledger
 * calls, not double payments. If the lock mechanism were removed entirely the
 * system would still pay each occurrence once; it would just work harder.
 *
 * Saying which of the two carries the guarantee matters: if someone later
 * replaces the lock with a different coordinator, they need to know they are
 * changing an optimisation and not the safety property.
 */
@Injectable()
export class SchedulerJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SchedulerJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly schedules: SchedulesService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    // Never overlap: a slow tick that overruns its interval would otherwise
    // stack up ticks and make contention worse exactly when things are slow.
    if (this.running) return;
    this.running = true;

    let holdsLock = false;
    try {
      holdsLock = await this.acquireLeadership();
      if (!holdsLock) return;

      const { executed, retried } = await this.schedules.runDue();
      if (executed || retried) {
        this.logger.log(`scheduler: ${executed} executed, ${retried} retried`);
      }
    } catch (e) {
      // Swallowed on purpose: an unhandled rejection here would take the
      // interval down with it and every schedule would silently stop.
      this.logger.warn(`scheduler tick failed: ${(e as Error).message}`);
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
