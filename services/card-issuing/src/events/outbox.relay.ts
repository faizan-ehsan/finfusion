import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, isNull, lt, sql } from 'drizzle-orm';
import { Topics, type EventEnvelope } from '@finfusion/events';
import { DB, type CardDb } from '../db/db.module.js';
import { outbox } from '../db/schema.js';
import { loadCardEnv } from '../config/env.js';
import { CardMetrics } from '../metrics/card.metrics.js';
import { AdvisoryLock } from '@finfusion/persistence';

const TICK_MS = 5_000;
const BATCH = 50;
const MAX_ATTEMPTS = 8;
const RELAY_LOCK_KEY = 0x0505_0002;

/**
 * Which card events are worth interrupting somebody about.
 *
 * A named table rather than an inline map, for the reason the payments relay
 * records: the notification-key gate finds keys by reading source for two
 * shapes, and a third shape is invisible to it. A key it cannot see is a key it
 * cannot check.
 *
 * Deliberately absent: `card.auth.requested` and `card.created`. The first fires
 * before any decision and would double every purchase notification; the second
 * announces something the user is looking at the moment it happens — they just
 * tapped "create card". Notifying someone about their own tap is how a tray
 * becomes noise.
 */
/**
 * A template key, or a function that picks one from the payload.
 *
 * A named alias rather than an inline annotation, and for a concrete reason:
 * `template-keys.spec.ts` finds topic→key tables with
 * `const \w*TEMPLATE\w*\s*:[^=]*=\s*\{`, and an inline
 * `Record<string, string | ((p) => string)>` contains `=>` — an `=` — so the
 * whole table becomes invisible to it. The gate then reported all six card
 * templates as having no producer, which is precisely the case its own failure
 * message warns about ("their sender is written in a shape `requestedKeys()`
 * cannot see").
 *
 * Reshaping the declaration is the right fix rather than widening the scanner:
 * the alias is clearer anyway, and a gate that has to understand every possible
 * type expression is a gate that will miss the next one.
 */
type TemplateChoice = string | ((payload: Record<string, unknown>) => string);

const CARD_TEMPLATES: Record<string, TemplateChoice> = {
  [Topics.card.authApproved]: 'card.authorized',
  [Topics.card.authDeclined]: 'card.declined',
  [Topics.card.captured]: 'card.captured',
  [Topics.card.refunded]: 'card.refunded',
  // A cardholder's own chargeback is a dispute opened; one the acquirer started
  // is a FinFusion dispute decided for them, the money arriving (P6.8) — the
  // same movement, but "dispute opened… we will keep you posted" would be false.
  [Topics.card.chargebackOpened]: (payload) => (payload.initiatedBy === 'acquirer' ? 'card.dispute_refunded' : 'card.chargeback'),
  // P6.8: the merchant won the dispute behind it, so the money leaves again —
  // the one card movement the cardholder did not start and most needs explained.
  [Topics.card.chargebackReversed]: 'card.chargeback_reversed',
  /*
   * One topic, two pieces of copy.
   *
   * `card.frozen` carries a `frozen` boolean and `topics.ts` argues for keeping
   * it that way — one lifecycle, one topic, consumers subscribe once. That is
   * right for a catalogue and wrong for a notification: `{{frozen}}` renders
   * the word "true" at a cardholder.
   *
   * So the *notification* layer is where the split belongs, and it is a function
   * rather than a second topic.
   */
  [Topics.card.frozen]: (payload) => (payload.frozen === false ? 'card.unfrozen' : 'card.frozen'),
  [Topics.card.orderStatusChanged]: 'card.order_update',
  /*
   * P5.11. The challenge push is what lets a purchase made on another screen
   * open the challenge on the phone — M05 §4 "3DS challenge via push" and the
   * mobile screens doc's "push-triggered". The payload has the challenge id and
   * never the code; the phone asks `/3ds/challenge` for a code of its own.
   */
  [Topics.card.threeDsChallenged]: 'card.3ds_challenge',
  // A new way to spend the card appeared. The one card event where "this was
  // not me" is most urgent, so it is not left to the user to go and look.
  [Topics.card.walletProvisioned]: 'card.wallet_added',
};

/**
 * The card events that are money moving, and so belong in the activity feed.
 * An authorization is a hold, not a movement — it becomes one when captured —
 * so only these three are sent.
 */
const ACTIVITY_TOPICS = new Set<string>([
  Topics.card.captured,
  Topics.card.refunded,
  Topics.card.chargebackOpened,
  Topics.card.chargebackReversed,
]);

/**
 * The third sink (P6.8): a cardholder's chargeback against a purchase at a
 * FinFusion merchant opens a dispute there, so the merchant can answer it and
 * their funds are frozen meanwhile (S26). Not one the acquirer itself started —
 * that is a dispute the merchant already lost, being returned through the
 * network, and the merchant service is the one that asked for it.
 */
export function forMerchant(topic: string, payload: Record<string, unknown>): boolean {
  return (
    topic === Topics.card.chargebackOpened &&
    payload.initiatedBy === 'cardholder' &&
    typeof payload.networkMerchantId === 'string' &&
    payload.networkMerchantId.startsWith('ffm-')
  );
}

/**
 * Drains the outbox: every card event reaches the notification service, and
 * failures are retried with backoff rather than lost.
 *
 * Same design as the payments relay — at-least-once with an attempt counter and
 * a dead-letter threshold. A card event that cannot be delivered is parked with
 * its error rather than retried forever, because a permanently undeliverable
 * row at the head of the queue starves everything behind it.
 */
@Injectable()
export class CardOutboxRelay implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CardOutboxRelay.name);
  private readonly env = loadCardEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  /** Taken and released on one reserved connection — see AdvisoryLock in @finfusion/persistence (P5.10). */
  private readonly lock = new AdvisoryLock(() => this.handle.client, RELAY_LOCK_KEY);

  /**
   * `metrics` is optional, and deliberately so.
   *
   * Nest always supplies it. `outbox.relay.int.spec.ts` constructs this class
   * directly, and making the argument required would have meant editing every
   * `new CardOutboxRelay(db)` in it — which is how P4.8 ended up with a relay
   * spec whose `this.savings` was `undefined`, silently exercising a code path
   * that could never fire. An optional argument with a guarded call site has one
   * failure mode (no gauges in that spec, which nothing asserts) instead of a
   * whole seam quietly disabled.
   */
  constructor(
    @Inject(DB) private readonly handle: CardDb,
    @Optional() private readonly metrics?: CardMetrics,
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
      const { published, failed } = await this.drain();
      if (published || failed) {
        this.logger.log(`card outbox: ${published} published, ${failed} failed`);
      }
      // After the drain, so the gauges describe what is *left* rather than what
      // was there before this pass did its work.
      await this.refreshGauges();
    } catch (e) {
      this.logger.warn(`card outbox tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.release().catch(() => undefined);
      this.running = false;
    }
  }

  async drain(): Promise<{ published: number; failed: number }> {
    const due = await this.handle.db
      .select()
      .from(outbox)
      .where(and(isNull(outbox.publishedAt), lt(outbox.attempts, MAX_ATTEMPTS)))
      .orderBy(asc(outbox.createdAt))
      .limit(BATCH);

    let published = 0;
    let failed = 0;

    for (const row of due) {
      try {
        await this.deliver(row.topic, row.payload as EventEnvelope);
        await this.handle.db
          .update(outbox)
          .set({ publishedAt: new Date(), lastError: null })
          .where(sql`${outbox.id} = ${row.id}`);
        published++;
        this.metrics?.outboxDelivered.inc({ topic: row.topic });
      } catch (e) {
        await this.handle.db
          .update(outbox)
          .set({ attempts: row.attempts + 1, lastError: (e as Error).message.slice(0, 300) })
          .where(sql`${outbox.id} = ${row.id}`);
        failed++;
        // Labelled by topic, so a sink refusing one kind of event is
        // distinguishable from a sink that is simply down. During the 404 era
        // this line would have been every card topic at once, which is the
        // shape that names the cause.
        this.metrics?.outboxFailures.inc({ topic: row.topic });
      }
    }

    return { published, failed };
  }

  /**
   * Sends the in-app notification, when the topic has one.
   *
   * A topic with no template is still marked published rather than retried: the
   * outbox's job is to get the event out of the transaction, and "no user needs
   * to hear about this" is a successful outcome, not a delivery failure.
   */
  private async deliver(topic: string, envelope: EventEnvelope): Promise<void> {
    await this.toActivity(topic, envelope);
    await this.toMerchant(topic, envelope);
    await this.notify(topic, envelope);
  }

  /** The merchant service, idempotent on the chargeback id, so a re-send opens one dispute. */
  private async toMerchant(topic: string, envelope: EventEnvelope): Promise<void> {
    if (!forMerchant(topic, envelope.payload as Record<string, unknown>)) return;
    const res = await fetch(`${this.env.MERCHANT_SERVICE_URL}/api/v1/internal/disputes/card-chargebacks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`merchant dispute sink responded ${res.status}: ${await res.text()}`);
  }

  /**
   * The second sink (M06): card money movements into the unified activity feed,
   * which is a payments-service projection that cannot read this schema — the
   * gap the Phase 5 audit left open. The payments side is idempotent on the
   * event id, so the relay's at-least-once retry cannot list a purchase twice.
   *
   * First, so a notification is never sent for something the feed then fails to
   * show; a failure here retries the row, and the notification with it.
   */
  private async toActivity(topic: string, envelope: EventEnvelope): Promise<void> {
    if (!ACTIVITY_TOPICS.has(topic)) return;
    const res = await fetch(`${this.env.PAYMENTS_SERVICE_URL}/api/v1/internal/activity/card-events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`activity sink responded ${res.status}: ${await res.text()}`);
  }

  private async notify(topic: string, envelope: EventEnvelope): Promise<void> {
    const entry = CARD_TEMPLATES[topic];
    if (!entry) return;

    const payload = envelope.payload as Record<string, unknown>;
    const userId = payload.userId as string | undefined;
    if (!userId) return;

    const template = typeof entry === 'function' ? entry(payload) : entry;

    /*
     * `POST /api/v1/notifications/send`, with the internal key and a `vars`
     * object — copied from `services/money/src/events/outbox.relay.ts`, which
     * has been the working caller since M02.
     *
     * ## What this replaced, and why nothing caught it
     *
     * The first version invented a plausible contract instead of reading one,
     * and got three things wrong at once:
     *
     * - it posted to `/api/v1/internal/notifications`, a route that does not
     *   exist — the notification service has exactly one send route and it is
     *   `notifications/send`;
     * - it sent no `x-internal-key`, so the right URL would have answered 401;
     * - it sent `data:`, where `SendNotificationDto` reads `vars` — so even
     *   authenticated, every template would have rendered with no variables.
     *
     * The result was a 404 per card event, a thrown error, and an outbox row
     * that retried forever. Card notifications had never once been delivered,
     * and the failure was invisible from every direction: the service logs a
     * retry rather than an error, the ledger was unaffected, and
     * `outbox.relay.int.spec.ts` pointed `NOTIFICATION_SERVICE_URL` at a stub
     * sink that answers 200 to any path — so the test proved the relay sends
     * *something* somewhere, which is the one thing that was never in doubt.
     *
     * The money relay's equivalent spec asserts `x-internal-key` is present and
     * that the URL contains `/notifications/send`. Ours now does the same; a
     * sink that accepts anything is a sink that verifies nothing.
     *
     * ## On idempotency
     *
     * The previous version sent an `idempotencyKey` built from `envelope.id`,
     * with a comment explaining the choice. The reasoning was right and the
     * field is not in the DTO, so nothing was ever reading it. Delivery is
     * at-least-once: the outbox marks `publishedAt` only after a 2xx, so a crash
     * between the two re-sends. That is the same contract every other relay in
     * the platform has, and de-duplicating it belongs in the notification
     * service, once, rather than in a key only one caller sends.
     */
    const res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-key': this.env.INTERNAL_API_KEY,
      },
      body: JSON.stringify({ userId, templateKey: template, vars: payload }),
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) {
      // The body, not just the status. A bare "responded 404" is what let this
      // sit: the response said which route was missing and nobody was printing it.
      throw new Error(`notification service responded ${res.status}: ${await res.text()}`);
    }
  }

  /**
   * The backlog, as two numbers.
   *
   * Split on the dead-letter threshold rather than reported as one total,
   * because they call for different responses: `pending` rising means the sink
   * is unhealthy *now* and will drain itself when it recovers; `dead_lettered`
   * above zero means rows have given up and no amount of waiting will deliver
   * them. Summing the two would hide the second inside the first.
   */
  private async refreshGauges(): Promise<void> {
    if (!this.metrics) return;
    const [row] = (await this.handle.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS}) AS pending,
        count(*) FILTER (WHERE published_at IS NULL AND attempts >= ${MAX_ATTEMPTS}) AS dead
      FROM cards.outbox
    `)) as unknown as Array<{ pending: string; dead: string }>;
    this.metrics.outboxPending.set(Number(row?.pending ?? 0));
    this.metrics.outboxDeadLettered.set(Number(row?.dead ?? 0));
  }

  private async acquire(): Promise<boolean> {
    return this.lock.tryAcquire();
  }

  private async release(): Promise<void> {
    await this.lock.release();
  }
}
