import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { TransfersService } from './transfers.service.js';

const TICK_MS = Number(process.env.RAIL_TICK_MS ?? 1_000);

/**
 * Drives the rail state machine forward.
 *
 * P03 asks for "rail callbacks via queue". In the sandbox there is no external
 * rail to call us back, so this poller *is* the queue: it asks the database
 * what is due and moves it. The important property is not how work arrives but
 * that processing it is idempotent — every transition is a conditional UPDATE
 * on the expected current status, so a real webhook, a retry, and this timer
 * can all fire for the same transfer and it still moves exactly once.
 *
 * That is what makes swapping this for a real queue a deployment change rather
 * than a rewrite (ADR-008).
 *
 * Ticks never overlap. Two concurrent passes over the same due row would be
 * *safe* — the conditional update sees to that — but they would post two
 * pointless ledger calls, and a job that generates load under contention is a
 * job that gets worse exactly when things are already bad.
 */
@Injectable()
export class RailJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RailJobs.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly transfers: TransfersService) {}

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
    try {
      const moved = await this.transfers.advanceDue();
      if (moved > 0) this.logger.debug(`advanced ${moved} transfer(s)`);
    } catch (e) {
      this.logger.warn(`rail tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
