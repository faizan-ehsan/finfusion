import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import { DB, type PaymentsDb } from '../db/db.module.js';
import { outbox } from '../db/schema.js';
import { loadPaymentsEnv } from '../config/env.js';

/** What the engagement service's rewards react to (ADR-019): a bill paid, a top-up, a P2P send. */
export const FORWARDED_TOPICS: string[] = [Topics.bill.paid, Topics.topup.completed, Topics.pay.p2pSent];
const TICK_MS = 2_000;
const BATCH = 50;
export const MAX_FORWARD_ATTEMPTS = 12;

/**
 * The outbox's second destination (P7.3): forwards the events that earn
 * rewards to the engagement service.
 *
 * A loop of its own, with its own columns (`forwarded_at`, `forward_attempts`)
 * rather than a step in the notification relay, for two reasons. A reward must
 * not be lost because a notification failed, and a notification must not be
 * sent twice because a reward did — one row, two destinations, each retried on
 * its own. The receiver stores each event by its id, so forwarding one twice
 * is answered "duplicate" and pays nothing more.
 */
@Injectable()
export class EngagementForwarder implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EngagementForwarder.name);
  private readonly env = loadPaymentsEnv();
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(DB) private readonly handle: PaymentsDb) {}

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
      await this.forwardOnce();
    } catch (e) {
      this.logger.warn(`engagement forwarder tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /** One pass. Exposed so a test can drive it. */
  async forwardOnce(): Promise<{ forwarded: number; failed: number }> {
    const rows = await this.handle.db
      .select({ id: outbox.id, topic: outbox.topic, payload: outbox.payload })
      .from(outbox)
      .where(and(isNull(outbox.forwardedAt), inArray(outbox.topic, FORWARDED_TOPICS), lt(outbox.forwardAttempts, MAX_FORWARD_ATTEMPTS)))
      .orderBy(asc(outbox.createdAt))
      .limit(BATCH);
    let forwarded = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const res = await fetch(`${this.env.ENGAGEMENT_SERVICE_URL}/api/v1/internal/rewards/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
          body: JSON.stringify({ topic: row.topic, event: row.payload }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) throw new Error(`engagement responded ${res.status}: ${(await res.text()).slice(0, 200)}`);
        await this.handle.db.update(outbox).set({ forwardedAt: new Date(), forwardError: null }).where(eq(outbox.id, row.id));
        forwarded++;
      } catch (e) {
        await this.handle.db
          .update(outbox)
          .set({ forwardAttempts: sql`${outbox.forwardAttempts} + 1`, forwardError: (e as Error).message.slice(0, 300) })
          .where(eq(outbox.id, row.id));
        failed++;
      }
    }
    if (failed) this.logger.warn(`engagement forwarder: ${forwarded} forwarded, ${failed} will be retried`);
    return { forwarded, failed };
  }
}
