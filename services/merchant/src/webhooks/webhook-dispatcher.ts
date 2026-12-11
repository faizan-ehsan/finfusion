import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import { DB, type MerchantDb } from '../db/db.module.js';
import {
  merchantEvents,
  merchants,
  webhookAttempts,
  webhookDeliveries,
  webhookEndpoints,
} from '../db/schema.js';
import { loadMerchantEnv } from '../config/env.js';
import { keyFromHex, open } from '../crypto/secrets.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { SandboxClock } from '../acquiring/sandbox-clock.js';
import { eventView } from '../acquiring/events.js';
import { enqueueEvent } from '../events/outbox.js';
import { signWebhook } from './signing.js';
import { postWebhook, type TransportResult } from './transport.js';
import { CLAIM_LEASE_MS, MAX_ATTEMPTS, REQUEST_TIMEOUT_MS, RETENTION_DAYS, retryDelayMs, TEST_EVENT_TYPE } from './policy.js';

export type DeliveryRow = typeof webhookDeliveries.$inferSelect;
export type EndpointRow = typeof webhookEndpoints.$inferSelect;
type EventRow = typeof merchantEvents.$inferSelect;

/** Requests in flight at once, per tick. A slow receiver holds one slot, not the queue. */
const CONCURRENCY = 8;
const BATCH = 50;
const FANOUT_BATCH = 500;

export const USER_AGENT = 'FinFusion-Webhooks/1.0';

/**
 * Delivers the event log to merchants' endpoints: fan-out, claim, sign, send,
 * record, and either finish, schedule the next try, or dead-letter.
 *
 * ## At least once, never twice at the same moment
 *
 * A delivery is **claimed** before it is sent: one `UPDATE … FOR UPDATE SKIP
 * LOCKED` bumps its attempt count and pushes `next_attempt_at` a lease into the
 * future. Two dispatchers cannot claim the same row, and a dispatcher that dies
 * mid-request leaves a row that comes due again when the lease runs out — so an
 * event is never lost, and may arrive twice. That is the promise every webhook
 * provider makes, and why every delivery carries `X-FF-Event-Id` to de-duplicate
 * on.
 *
 * ## Nothing here can move money
 *
 * The dispatcher reads the event log and writes delivery state. It touches no
 * ledger and calls no other service, so the worst a bug here can do is send an
 * event late, twice, or not at all — each of which the log shows and a person
 * can repair with a resend.
 */
@Injectable()
export class WebhookDispatcher {
  private readonly logger = new Logger(WebhookDispatcher.name);
  private readonly env = loadMerchantEnv();
  private readonly secretKey = keyFromHex(this.env.MERCHANT_SECRET_KEY);

  /** Overridable by the integration suite, which needs a short timeout and a local receiver. */
  timeoutMs = REQUEST_TIMEOUT_MS;
  allowLocal = this.env.MERCHANT_WEBHOOKS_ALLOW_LOCAL;
  random: () => number = Math.random;

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly clock: SandboxClock,
    @Optional() private readonly metrics?: MerchantMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Fan-out ----------------------------------------------------------------------

  /**
   * Turns new events into deliveries: one per enabled endpoint of the same
   * merchant and mode that subscribes to the type and **existed when the event
   * happened** — an endpoint added at three o'clock is not sent the morning's
   * payments. One statement, so an event is marked dispatched exactly when its
   * deliveries exist; running it twice makes nothing twice (the unique index).
   */
  async fanOut(now = new Date(), limit = FANOUT_BATCH): Promise<{ events: number; deliveries: number }> {
    const at = now.toISOString();
    const [row] = (await this.db.execute(sql`
      WITH due AS (
        SELECT id, merchant_id, mode, type, created_at
        FROM ${merchantEvents}
        WHERE dispatched_at IS NULL
        ORDER BY created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ), ins AS (
        INSERT INTO ${webhookDeliveries} (merchant_id, endpoint_id, event_id, event_type, mode, kind, status, next_attempt_at)
        SELECT d.merchant_id, e.id, d.id, d.type, d.mode, 'event', 'pending', ${at}::timestamptz
        FROM due d
        JOIN ${webhookEndpoints} e
          ON e.merchant_id = d.merchant_id
         AND e.mode = d.mode
         AND e.status = 'enabled'
         AND e.created_at <= d.created_at
         AND (d.type = ANY(e.events) OR '*' = ANY(e.events))
        ON CONFLICT (endpoint_id, event_id) WHERE kind = 'event' DO NOTHING
        RETURNING 1
      ), marked AS (
        UPDATE ${merchantEvents} m SET dispatched_at = ${at}::timestamptz
        FROM due WHERE m.id = due.id
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM marked)::int AS events, (SELECT count(*) FROM ins)::int AS deliveries
    `)) as unknown as Array<{ events: number; deliveries: number }>;
    return { events: Number(row?.events ?? 0), deliveries: Number(row?.deliveries ?? 0) };
  }

  // --- Dispatch ---------------------------------------------------------------------

  /** Sends every delivery that is due, up to a batch. */
  async dispatchDue(now = new Date(), batch = BATCH): Promise<{ succeeded: number; failed: number; dead: number }> {
    const claimed = await this.claim(now, batch);
    const tally = { succeeded: 0, failed: 0, dead: 0 };
    await pool(
      claimed,
      CONCURRENCY,
      async (d) => {
        const after = await this.send(d, now);
        if (after.status === 'succeeded') tally.succeeded++;
        else if (after.status === 'dead') tally.dead++;
        else if (after.status === 'pending') tally.failed++;
      },
      // The claim's lease brings the delivery back; say why it needs to.
      (d, e) => this.logger.warn(`webhook ${d.id} could not be recorded, will retry after its lease: ${(e as Error).message}`),
    );
    return tally;
  }

  /**
   * Sends one delivery now, whatever its schedule — a resend or a test ping the
   * person is waiting on. Answers the delivery as it stands afterwards.
   */
  async deliverNow(deliveryId: string, now = new Date()): Promise<DeliveryRow> {
    const [claimed] = await this.claimById(deliveryId, now);
    if (!claimed) {
      const [row] = await this.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId));
      return row;
    }
    return this.send(claimed, now);
  }

  private async claim(now: Date, batch: number): Promise<DeliveryRow[]> {
    const at = now.toISOString();
    const lease = new Date(now.getTime() + CLAIM_LEASE_MS).toISOString();
    const ids = (await this.db.execute(sql`
      UPDATE ${webhookDeliveries} d
      SET attempts = d.attempts + 1,
          last_attempt_at = ${at}::timestamptz,
          next_attempt_at = ${lease}::timestamptz,
          updated_at = ${at}::timestamptz
      WHERE d.id IN (
        SELECT id FROM ${webhookDeliveries}
        WHERE status = 'pending' AND next_attempt_at <= ${at}::timestamptz
        ORDER BY next_attempt_at
        LIMIT ${batch}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING d.id
    `)) as unknown as Array<{ id: string }>;
    if (ids.length === 0) return [];
    return this.db.select().from(webhookDeliveries).where(inArray(webhookDeliveries.id, ids.map((r) => r.id)));
  }

  private async claimById(id: string, now: Date): Promise<DeliveryRow[]> {
    return this.db
      .update(webhookDeliveries)
      .set({
        attempts: sql`${webhookDeliveries.attempts} + 1`,
        lastAttemptAt: now,
        nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS),
        updatedAt: now,
      })
      .where(and(eq(webhookDeliveries.id, id), eq(webhookDeliveries.status, 'pending')))
      .returning();
  }

  /** Sign, POST, record. A claimed delivery always comes out with an attempt recorded or a reason it was not sent. */
  private async send(d: DeliveryRow, now: Date): Promise<DeliveryRow> {
    const [endpoint] = await this.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, d.endpointId));
    if (!endpoint || endpoint.status !== 'enabled') return this.cancel(d, now, 'The endpoint was disabled before this was sent');

    let event: EventRow | undefined;
    if (d.eventId) {
      [event] = await this.db.select().from(merchantEvents).where(eq(merchantEvents.id, d.eventId));
      if (!event) return this.cancel(d, now, 'The event no longer exists');
    }

    const body = this.bodyFor(d, endpoint, event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      'x-ff-event-id': event?.id ?? d.id,
      'x-ff-event-type': d.eventType,
      'x-ff-delivery-id': d.id,
      'x-ff-delivery-attempt': String(d.attempts),
      'x-ff-timestamp': timestamp,
      'x-ff-signature': signWebhook(this.secretsFor(endpoint, now), timestamp, body),
    };
    const startedAt = new Date();
    const result = await postWebhook(endpoint.url, headers, body, { timeoutMs: this.timeoutMs, allowLocal: this.allowLocal });
    return this.record(d, endpoint, event, result, startedAt, now);
  }

  /** The exact bytes sent — the event as `GET /events` shows it, or a test ping. */
  bodyFor(d: DeliveryRow, endpoint: EndpointRow, event: EventRow | undefined): string {
    if (event) return JSON.stringify(eventView(event));
    return JSON.stringify({
      id: d.id,
      object: 'event',
      type: TEST_EVENT_TYPE,
      mode: d.mode,
      objectId: endpoint.id,
      data: {
        message: 'A test event from FinFusion. Answer with any 2xx status to show this endpoint works.',
        endpointId: endpoint.id,
      },
      created: Math.floor(d.createdAt.getTime() / 1000),
      createdAt: d.createdAt.toISOString(),
    });
  }

  /** The current secret, then the previous one while its rotation grace lasts. */
  secretsFor(endpoint: EndpointRow, now: Date): string[] {
    const out = [open({ ciphertext: endpoint.secretCiphertext, iv: endpoint.secretIv, tag: endpoint.secretTag }, this.secretKey)];
    if (
      endpoint.prevSecretCiphertext &&
      endpoint.prevSecretIv &&
      endpoint.prevSecretTag &&
      endpoint.prevSecretExpiresAt &&
      endpoint.prevSecretExpiresAt > now
    ) {
      out.push(open({ ciphertext: endpoint.prevSecretCiphertext, iv: endpoint.prevSecretIv, tag: endpoint.prevSecretTag }, this.secretKey));
    }
    return out;
  }

  private async record(
    d: DeliveryRow,
    endpoint: EndpointRow,
    event: EventRow | undefined,
    result: TransportResult,
    startedAt: Date,
    now: Date,
  ): Promise<DeliveryRow> {
    const ok = result.statusCode !== null && result.statusCode >= 200 && result.statusCode < 300;
    const error = ok ? null : describeFailure(result);
    // A test ping gets one try: the person who sent it is reading the answer,
    // and the same ping arriving again two minutes later would only confuse.
    const delay =
      ok || result.permanent || d.kind === 'test' ? null : retryDelayMs(d.attempts, this.clock.dayLengthSeconds, this.random);
    const status = ok ? 'succeeded' : delay === null ? 'dead' : 'pending';
    const eventId = event?.id ?? d.id;

    const updated = await this.db.transaction(async (tx) => {
      await tx
        .insert(webhookAttempts)
        .values({
          deliveryId: d.id,
          attempt: d.attempts,
          startedAt,
          latencyMs: result.latencyMs,
          statusCode: result.statusCode,
          error,
          responseBody: result.body,
        })
        .onConflictDoNothing();

      // Conditional on `pending`: a delivery cancelled while its request was in
      // flight stays cancelled. The attempt above is still worth keeping.
      const [row] = await tx
        .update(webhookDeliveries)
        .set({
          status,
          nextAttemptAt: delay === null ? null : new Date(now.getTime() + delay),
          lastStatusCode: result.statusCode,
          lastError: error,
          lastLatencyMs: result.latencyMs,
          deliveredAt: ok ? now : null,
          updatedAt: now,
        })
        .where(and(eq(webhookDeliveries.id, d.id), eq(webhookDeliveries.status, 'pending')))
        .returning();
      if (!row) return undefined;

      await tx
        .update(webhookEndpoints)
        .set(
          ok
            ? { consecutiveFailures: 0, lastSuccessAt: now }
            : { consecutiveFailures: sql`${webhookEndpoints.consecutiveFailures} + 1`, lastFailureAt: now },
        )
        .where(eq(webhookEndpoints.id, endpoint.id));

      if (ok) {
        await enqueueEvent(tx, Topics.webhook.delivered, d.id, {
          deliveryId: d.id,
          endpointId: endpoint.id,
          merchantId: d.merchantId,
          eventType: d.eventType,
          eventId,
          attempt: d.attempts,
          statusCode: result.statusCode,
          latencyMs: result.latencyMs,
          livemode: d.mode === 'live',
        });
      } else if (status === 'dead' && d.kind === 'event') {
        // Only an automatic delivery tells the team. A resend or a test ping that
        // fails was started by someone who is looking at the answer.
        const [merchant] = await tx
          .select({ ownerUserId: merchants.ownerUserId, name: merchants.displayName })
          .from(merchants)
          .where(eq(merchants.id, d.merchantId));
        await enqueueEvent(tx, Topics.webhook.failed, d.id, {
          deliveryId: d.id,
          endpointId: endpoint.id,
          merchantId: d.merchantId,
          ownerUserId: merchant.ownerUserId,
          merchantName: merchant.name,
          endpointUrl: endpoint.url,
          eventType: d.eventType,
          eventId,
          attempts: d.attempts,
          lastStatusCode: result.statusCode,
          error: error ?? 'failed',
          livemode: d.mode === 'live',
        });
      }
      return row;
    });

    this.metrics?.webhookLatency.observe(result.latencyMs / 1000);
    this.metrics?.webhookDeliveries.inc({ outcome: ok ? 'success' : status === 'dead' ? 'dead_lettered' : 'failure' });
    if (status === 'dead' && updated && d.kind !== 'test') {
      this.logger.warn(`webhook ${d.id} dead-lettered after ${d.attempts} attempts: ${error}`);
    }
    if (updated) return updated;
    const [current] = await this.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, d.id));
    return current;
  }

  private async cancel(d: DeliveryRow, now: Date, reason: string): Promise<DeliveryRow> {
    const [row] = await this.db
      .update(webhookDeliveries)
      .set({ status: 'canceled', nextAttemptAt: null, lastError: reason, updatedAt: now })
      .where(and(eq(webhookDeliveries.id, d.id), eq(webhookDeliveries.status, 'pending')))
      .returning();
    if (row) return row;
    const [current] = await this.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, d.id));
    return current;
  }

  // --- Housekeeping ---------------------------------------------------------------

  /** Deliveries in a final state older than the retention window go, with their attempts. */
  async sweep(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - RETENTION_DAYS * 86_400_000).toISOString();
    const rows = (await this.db.execute(sql`
      DELETE FROM ${webhookDeliveries}
      WHERE id IN (
        SELECT id FROM ${webhookDeliveries}
        WHERE status IN ('succeeded', 'dead', 'canceled') AND updated_at < ${before}::timestamptz
        LIMIT 1000
      )
      RETURNING 1
    `)) as unknown as unknown[];
    return rows.length;
  }

  async refreshGauges(): Promise<void> {
    if (!this.metrics) return;
    const [row] = (await this.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE status = 'pending') AS pending,
        count(*) FILTER (WHERE status = 'dead') AS dead
      FROM ${webhookDeliveries}
    `)) as unknown as Array<{ pending: string; dead: string }>;
    this.metrics.webhookPending.set(Number(row?.pending ?? 0));
    this.metrics.webhookDeadLettered.set(Number(row?.dead ?? 0));
  }
}

/** One line a person can act on, from an answer that was not a 2xx. */
export function describeFailure(r: TransportResult): string {
  if (r.statusCode === null) return (r.error ?? 'No response').slice(0, 500);
  if (r.statusCode >= 300 && r.statusCode < 400) {
    return `HTTP ${r.statusCode} redirect${r.location ? ` to ${r.location}` : ''} — webhooks do not follow redirects; use the final URL`.slice(0, 500);
  }
  return `HTTP ${r.statusCode}`;
}

/** Runs `fn` over `items` with at most `limit` in flight; one failure does not stop the rest. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>, onError: (item: T, e: unknown) => void): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item).catch((e: unknown) => onError(item, e));
    }
  });
  await Promise.all(workers);
}

export { MAX_ATTEMPTS };
