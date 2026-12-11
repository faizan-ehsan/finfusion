import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';
import { Counter, Gauge, MetricsService } from '@finfusion/platform';
import { DB, type MoneyDb } from '../db/db.module.js';
import { outbox } from '../db/schema.js';
import { TOPICS, type EventEnvelope } from './envelope.js';

const TICK_MS = 5_000;
const BATCH = 50;
const MAX_ATTEMPTS = 8;

/**
 * Catalogued topic -> notification template key. Topics with no entry here are
 * acked without notifying (they exist for other consumers).
 */
const NOTIFY_TEMPLATE: Record<string, string> = {
  [TOPICS.fxAlertTriggered]: 'fx.alert.triggered',
  [TOPICS.fxConverted]: 'fx.converted',
  'wallet.demo_funded': 'wallet.demo_funded',
};

interface OutboxRow {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
  attempts: number;
}

/**
 * Transactional-outbox relay (M02 §4).
 *
 * Every state change writes its event inside the same DB transaction; this job
 * drains those rows and delivers them. Today the only sink is the notification
 * service (so a fired rate alert actually reaches the user's inbox); when
 * Redpanda comes online the same loop publishes to the broker instead, with no
 * change to any producer.
 *
 * Delivery is at-least-once: a row is marked published only after the sink
 * accepts it. `attempts` grows on failure with exponential spacing, and a row
 * that exhausts MAX_ATTEMPTS is parked rather than retried forever — but left
 * unpublished so it shows up in the dead-letter gauge.
 */
@Injectable()
export class OutboxRelay implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  private readonly delivered: Counter<'topic'>;
  private readonly failed: Counter<'topic'>;
  private readonly pending: Gauge<string>;
  private readonly deadLettered: Gauge<string>;

  constructor(
    @Inject(DB) private readonly handle: MoneyDb,
    metrics: MetricsService,
  ) {
    const registers = [metrics.registry];
    this.delivered = new Counter({
      name: 'finfusion_outbox_delivered_total',
      help: 'Outbox events successfully delivered to a sink.',
      labelNames: ['topic'] as const,
      registers,
    });
    this.failed = new Counter({
      name: 'finfusion_outbox_delivery_failures_total',
      help: 'Outbox delivery attempts that failed.',
      labelNames: ['topic'] as const,
      registers,
    });
    this.pending = new Gauge({
      name: 'finfusion_outbox_pending',
      help: 'Undelivered outbox rows. A steadily rising value means the sink is down.',
      registers,
    });
    this.deadLettered = new Gauge({
      name: 'finfusion_outbox_dead_lettered',
      help: 'Outbox rows that exhausted their retries and need operator attention.',
      registers,
    });
  }

  private get db() {
    return this.handle.db;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return; // never overlap ticks
    this.running = true;
    try {
      await this.drain();
      await this.refreshGauges();
    } catch (e) {
      this.logger.warn(`outbox relay tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async drain(): Promise<void> {
    const rows = (await this.db
      .select({
        id: outbox.id,
        topic: outbox.topic,
        payload: outbox.payload,
        attempts: outbox.attempts,
      })
      .from(outbox)
      .where(and(isNull(outbox.publishedAt), lt(outbox.attempts, MAX_ATTEMPTS)))
      .orderBy(asc(outbox.createdAt))
      .limit(BATCH)) as unknown as OutboxRow[];

    for (const row of rows) {
      // Exponential spacing without a scheduler: a row that has already failed
      // n times is only retried on roughly every 2^n-th tick.
      if (row.attempts > 0 && Math.random() > 1 / 2 ** Math.min(row.attempts, 5)) continue;
      try {
        await this.deliver(row);
        await this.db
          .update(outbox)
          .set({ publishedAt: new Date(), lastError: null })
          .where(eq(outbox.id, row.id));
        this.delivered.inc({ topic: row.topic });
      } catch (e) {
        const message = (e as Error).message.slice(0, 500);
        await this.db
          .update(outbox)
          .set({ attempts: sql`${outbox.attempts} + 1`, lastError: message })
          .where(eq(outbox.id, row.id));
        this.failed.inc({ topic: row.topic });
        this.logger.warn(
          `outbox ${row.topic} delivery failed (attempt ${row.attempts + 1}): ${message}`,
        );
      }
    }
  }

  /**
   * Unwraps the event envelope. Rows written before the envelope existed are a
   * bare payload; treating both shapes uniformly means the backlog drains
   * rather than dead-lettering on a format change.
   */
  private body(row: OutboxRow): Record<string, unknown> {
    const p = row.payload as Partial<EventEnvelope> & Record<string, unknown>;
    return p && typeof p === 'object' && 'payload' in p && 'id' in p
      ? (p.payload as Record<string, unknown>)
      : (row.payload);
  }

  /** Route one event to its sink. Unknown topics are acked so they don't jam the queue. */
  private async deliver(row: OutboxRow): Promise<void> {
    const template = NOTIFY_TEMPLATE[row.topic];
    if (!template) return; // nothing subscribes yet — ack and move on

    const body = this.body(row);
    const userId = body.userId as string | undefined;
    if (!userId) return; // not a user-addressed event

    // A manual conversion already showed the user a receipt on screen; telling
    // them again in their inbox is noise. Only the *automatic* ones, which
    // happen without the user present, are worth a notification.
    if (row.topic === TOPICS.fxConverted && body.auto !== true) return;

    await this.sendNotification(userId, template, this.varsFor(row));
  }

  /** Flattens an event payload into the string vars a template interpolates. */
  private varsFor(row: OutboxRow): Record<string, string> {
    const p = this.body(row);
    // Primitives only. String() on an object gives '[object Object]', which is
    // a JS value in user-facing text � see the payments relay's 	ext() helper.
    const str = (k: string) => {
      const v = p[k];
      if (v === null || v === undefined) return '';
      if (typeof v === 'string') return v;
      if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
        return String(v);
      }
      return '';
    };
    switch (row.topic) {
      case TOPICS.fxAlertTriggered:
        return {
          pair: str('pair'),
          rate: str('rate'),
          threshold: str('threshold'),
          direction: str('direction') === 'above' ? 'above' : 'below',
        };
      case TOPICS.fxConverted:
        return {
          fromAsset: str('fromAsset'),
          toAsset: str('toAsset'),
          fromAmount: str('fromAmount'),
          toAmount: str('toAmount'),
          rate: str('rate'),
        };
      case 'wallet.demo_funded': {
        const funded = Array.isArray(p.funded) ? (p.funded as unknown[]) : [];
        return { count: String(funded.length) };
      }
      default:
        return {};
    }
  }

  private async sendNotification(
    userId: string,
    templateKey: string,
    vars: Record<string, string>,
  ): Promise<void> {
    const base =
      process.env.NOTIFICATION_SERVICE_URL ??
      `http://localhost:${process.env.NOTIFICATION_SERVICE_PORT ?? '3005'}`;
    const res = await fetch(`${base}/api/v1/notifications/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-key': process.env.INTERNAL_API_KEY ?? 'dev-internal-key',
      },
      body: JSON.stringify({ userId, templateKey, vars }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`notification service responded ${res.status}: ${await res.text()}`);
    }
  }

  private async refreshGauges(): Promise<void> {
    const [row] = (await this.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS}) AS pending,
        count(*) FILTER (WHERE published_at IS NULL AND attempts >= ${MAX_ATTEMPTS}) AS dead
      FROM money.outbox
    `)) as unknown as Array<{ pending: string; dead: string }>;
    this.pending.set(Number(row?.pending ?? 0));
    this.deadLettered.set(Number(row?.dead ?? 0));
  }
}
