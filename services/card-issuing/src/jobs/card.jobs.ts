import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, eq, lte, sql } from 'drizzle-orm';
import { buildEvent, Topics } from '@finfusion/events';
import { DB, type CardDb } from '../db/db.module.js';
import { cardEvents, outbox, physicalOrders } from '../db/schema.js';
import { AuthorizationsService } from '../authorizations/authorizations.service.js';
import { CardMetrics } from '../metrics/card.metrics.js';
import { IdempotencyService } from '../network/idempotency.service.js';
import { loadCardEnv } from '../config/env.js';
import { AdvisoryLock } from '@finfusion/persistence';

const LEADER_LOCK_KEY = 0x0505_0001;

/** How long each delivery stage takes in the simulation. */
const DELIVERY_STAGES: Record<
  string,
  { next: 'printed' | 'shipped' | 'delivered'; seconds: number }
> = {
  ordered: { next: 'printed', seconds: 20 },
  printed: { next: 'shipped', seconds: 30 },
  shipped: { next: 'delivered', seconds: 40 },
};

/**
 * Two jobs, one tick: release expired authorizations, and walk physical orders
 * along their delivery.
 *
 * ## The lock is an optimisation; the guards are the correctness
 *
 * Same shape as `PayoutsJobs`, and with the correction M04 had to make. The
 * advisory lock stops N instances doing the same work, but it is not what makes
 * the work safe — `void()` refuses an authorization that is not `approved` or
 * `partially_captured`, and the delivery advance is a conditional UPDATE. Two
 * instances racing produce one release and one no-op.
 *
 * That distinction cost a day in P4: the payout jobs comment claimed derived
 * keys made concurrency safe, which was true of the *ledger* and false of the
 * service's own counters. So this comment claims only what the guards actually
 * enforce.
 */
@Injectable()
export class CardJobs implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CardJobs.name);
  private readonly env = loadCardEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: CardDb,
    private readonly auth: AuthorizationsService,
    private readonly metrics: CardMetrics,
    private readonly idempotency: IdempotencyService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.env.CARD_TICK_MS);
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

      const released = await this.auth.releaseExpired();
      if (released) this.logger.log(`released ${released} expired authorization(s)`);

      // Purchases abandoned at the 3-D Secure screen (P5.11). They hold no
      // money, but until something closes them they sit on the statement as
      // "waiting" forever and never produce the decline the cardholder is owed.
      const closed = await this.auth.closeStaleChallenges();
      if (closed) this.logger.log(`closed ${closed} unanswered 3-D Secure challenge(s)`);

      const advanced = await this.advanceDeliveries();
      if (advanced) this.logger.log(`advanced ${advanced} card delivery(ies)`);

      await this.refreshOpenHolds();
      this.metrics.expiryStuck.set(await this.auth.stuckExpiries());

      // Remembered network answers older than the retention window. Past it, a
      // retry is a new request — 24 hours is far beyond any network's retry
      // horizon and short enough that the table stays small.
      const swept = await this.idempotency.sweep();
      if (swept) this.logger.log(`swept ${swept} expired idempotency key(s)`);
    } catch (e) {
      this.logger.warn(`card tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.release().catch(() => undefined);
      this.running = false;
    }
  }

  /**
   * Walks one stage per due order, emitting the event the tracking screen and
   * the push notification both read.
   *
   * Public, like `AuthorizationsService.releaseExpired()` next door and for the
   * same reason: this is an *operation*, not an internal detail, and a job whose
   * only entry point is a timer can only be tested by waiting — which is how a
   * suite acquires a sleep and a flake. Nothing outside the tick calls it in
   * production.
   */
  async advanceDeliveries(): Promise<number> {
    const due = await this.handle.db
      .select()
      .from(physicalOrders)
      .where(
        and(
          sql`${physicalOrders.status} IN ('ordered','printed','shipped')`,
          lte(physicalOrders.nextAdvanceAt, new Date()),
        ),
      )
      .limit(25);

    let advanced = 0;
    for (const order of due) {
      const stage = DELIVERY_STAGES[order.status];
      if (!stage) continue;

      const delivered = stage.next === 'delivered';
      const updated = await this.handle.db
        .update(physicalOrders)
        .set({
          status: stage.next,
          // Conditional on the status we read, so a second worker that got here
          // first leaves this one with nothing to do rather than double-advancing.
          nextAdvanceAt: delivered ? null : new Date(Date.now() + stage.seconds * 1000),
          deliveredAt: delivered ? new Date() : null,
          updatedAt: new Date(),
        })
        .where(and(eq(physicalOrders.id, order.id), eq(physicalOrders.status, order.status)))
        .returning({ id: physicalOrders.id });

      if (!updated.length) continue;

      await this.handle.db.transaction(async (tx) => {
        await tx.insert(cardEvents).values({
          cardId: order.cardId,
          userId: order.userId,
          kind: 'card.order_status_changed',
          detail: { orderId: order.id, status: stage.next, trackingRef: order.trackingRef },
          actor: 'system',
          traceId: null,
        });

        await tx.insert(outbox).values({
          topic: Topics.card.orderStatusChanged,
          payload: buildEvent({
            type: Topics.card.orderStatusChanged,
            aggregateId: order.id,
            traceId: order.id,
            actor: order.userId,
            payload: {
              orderId: order.id,
              cardId: order.cardId,
              userId: order.userId,
              status: stage.next,
              trackingRef: order.trackingRef,
            },
          }),
        });
      });

      advanced++;
    }
    return advanced;
  }

  /**
   * The open-hold gauge. Recomputed from the authorizations rather than
   * maintained incrementally, for the same reason limit usage is: a gauge that
   * drifts is worse than no gauge, because somebody will believe it.
   *
   * Public for test, per the note on `advanceDeliveries`.
   */
  async refreshOpenHolds(): Promise<void> {
    const rows = (await this.handle.db.execute(sql`
      SELECT asset, SUM(amount_minor - captured_minor)::text AS held
        FROM cards.authorizations
       WHERE status IN ('approved','partially_captured')
       GROUP BY asset
    `)) as unknown as Array<{ asset: string; held: string }>;

    for (const row of rows) this.metrics.openHolds.set({ asset: row.asset }, Number(row.held));
  }

  private async acquire(): Promise<boolean> {
    return this.lock.tryAcquire();
  }

  private async release(): Promise<void> {
    await this.lock.release();
  }
}
