import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { VouchersService } from './vouchers.service.js';
import { AdvisoryLock } from '@finfusion/persistence';

/** Hourly. Expiry is a date, not a moment — finer resolution buys nothing. */
const TICK_MS = Number(process.env.VOUCHER_TICK_MS ?? 3_600_000);

/** Distinct from the scheduler's and auto-pay's, so the three never serialise. */
const LEADER_LOCK_KEY = 0xf1f0704c; // "FinFusion vouchers", arbitrary but fixed

/**
 * Expires vouchers whose date has passed and refunds the buyer.
 *
 * ## Leader election is an optimisation, not the correctness mechanism
 *
 * The same caveat that sits on `SchedulerJobs` and `AutopayJobs`, and it is
 * worth repeating because it is easy to believe the opposite. Exactly-once
 * comes from two things that hold with or without a lock: the conditional
 * `UPDATE … WHERE status = 'issued'` that claims each voucher, and the ledger
 * key `voucher:<id>:redeem`, which is the *same* key a real redemption uses —
 * so an expiry sweep racing a genuine last-second redemption cannot both pay
 * out. The lock only stops N instances doing the same futile work.
 *
 * ## Why an hour, and why it does not matter if a tick is missed
 *
 * A voucher expiring is not time-critical: the money is already unreachable the
 * moment `expires_at` passes, because `redeem` checks the date rather than the
 * status. This job exists to make the *books* honest — to bring
 * `VOUCHERS_OUTSTANDING` down and give the row a status a person can read. A
 * missed hour, or a missed day, changes nothing except how stale that number
 * is, and the next tick catches up because the query is "everything due", not
 * "everything due since last time".
 */
@Injectable()
export class VouchersJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VouchersJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: PaymentsDb,
    private readonly vouchers: VouchersService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    // One sweep at boot: a deployment that has been down over a weekend should
    // not wait an hour to tell the truth about its own liabilities.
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

      const { expired, refunded } = await this.vouchers.expireDue();
      if (expired) {
        this.logger.log(`vouchers: ${expired} expired, ${refunded} returned to buyers`);
      }
    } catch (e) {
      // Swallowed: an unhandled rejection here would take the interval down
      // with it and the liability would quietly stop being maintained.
      this.logger.warn(`voucher expiry tick failed: ${(e as Error).message}`);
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
