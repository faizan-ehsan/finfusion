import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import {
  merchantEvents,
  WEBHOOK_DELIVERY_STATUSES,
  webhookAttempts,
  webhookDeliveries,
  webhookEndpoints,
  type KeyMode,
} from '../db/schema.js';
import { MerchantAccess, type MerchantRow } from '../access/merchant-access.service.js';
import { audit } from '../audit/audit.js';
import { loadMerchantEnv } from '../config/env.js';
import { keyFromHex, open, randomBase62, seal } from '../crypto/secrets.js';
import { eventView, MERCHANT_EVENT_TYPES } from '../acquiring/events.js';
import { PaymentQueriesService } from '../acquiring/payment-queries.service.js';
import { isUniqueViolation, isUuid, keysetOrder, keysetPage, keysetWhere, where } from '../acquiring/common.js';
import { WebhookDispatcher, type DeliveryRow, type EndpointRow } from './webhook-dispatcher.js';
import {
  ALL_EVENTS,
  checkSubscribedEvents,
  checkWebhookUrl,
  DEFAULT_ROTATION_GRACE_HOURS,
  EVENT_TYPE_DESCRIPTIONS,
  MAX_ATTEMPTS,
  MAX_ENDPOINTS,
  TEST_EVENT_TYPE,
} from './policy.js';
import type { CreateWebhookEndpointDto, RedriveWebhookDto, RotateWebhookSecretDto, UpdateWebhookEndpointDto } from './webhooks.dto.js';

type PortalUser = { sub: string; stepUp?: boolean };

/** Redrive replays at most this many dead deliveries per call; call again for more. */
export const REDRIVE_LIMIT = 1_000;

/**
 * Webhooks in the portal (screen #29): endpoints, their signing secrets, the
 * delivery log, resend, redrive, and the event log with what became of each
 * event. Everything here needs `developers:manage`, and every lookup is scoped
 * by merchant, so another business's endpoint id is a 404 (P06 §Security).
 */
@Injectable()
export class WebhooksService {
  private readonly env = loadMerchantEnv();
  private readonly secretKey = keyFromHex(this.env.MERCHANT_SECRET_KEY);
  /** Overridable by the integration suite. */
  allowLocal = this.env.MERCHANT_WEBHOOKS_ALLOW_LOCAL;

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly access: MerchantAccess,
    private readonly dispatcher: WebhookDispatcher,
    private readonly queries: PaymentQueriesService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Catalogue ------------------------------------------------------------------

  eventTypes() {
    return MERCHANT_EVENT_TYPES.map((type) => ({
      type,
      group: type.split('.')[0],
      description: EVENT_TYPE_DESCRIPTIONS[type],
    }));
  }

  // --- Endpoints ------------------------------------------------------------------

  async list(merchantId: string, userId: string, mode?: KeyMode) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const rows = await this.db
      .select()
      .from(webhookEndpoints)
      .where(where(eq(webhookEndpoints.merchantId, merchantId), mode ? eq(webhookEndpoints.mode, mode) : undefined))
      .orderBy(asc(webhookEndpoints.createdAt));
    const stats = await this.stats24h(rows.map((r) => r.id));
    return rows.map((r) => this.endpointView(r, stats.get(r.id)));
  }

  async get(merchantId: string, userId: string, endpointId: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const row = await this.owned(merchantId, endpointId);
    const stats = await this.stats24h([row.id]);
    return this.endpointView(row, stats.get(row.id));
  }

  /**
   * Adds an endpoint and answers its signing secret — also revealable later, but
   * shown here because the next thing a developer does is paste it into their
   * server. A live endpoint needs a verified business and a step-up, like a
   * live API key: whoever holds its secret can forge a `payment.succeeded` to
   * the merchant's own server.
   */
  async create(merchantId: string, user: PortalUser, dto: CreateWebhookEndpointDto) {
    const { merchant } = await this.access.requireActive(merchantId, user.sub, 'developers:manage');
    this.assertModeAllowed(merchant, dto.mode, user);
    const url = checkWebhookUrl(dto.url, dto.mode, this.allowLocal);
    const events = checkSubscribedEvents(dto.events);

    const [{ count }] = (await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.merchantId, merchantId), eq(webhookEndpoints.mode, dto.mode)))) as Array<{ count: number }>;
    if (count >= MAX_ENDPOINTS) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, `A business may have ${MAX_ENDPOINTS} ${dto.mode} endpoints. Delete one first.`);
    }

    const minted = this.mintSecret();
    try {
      const row = await this.db.transaction(async (tx) => {
        const [created] = await tx
          .insert(webhookEndpoints)
          .values({
            merchantId,
            mode: dto.mode,
            url,
            description: dto.description?.trim() || null,
            events,
            secretCiphertext: minted.sealed.ciphertext,
            secretIv: minted.sealed.iv,
            secretTag: minted.sealed.tag,
            secretHint: minted.hint,
            createdBy: user.sub,
          })
          .returning();
        await audit(tx, merchantId, { kind: 'user', id: user.sub }, 'webhook.endpoint_created', created.id, {
          url,
          mode: dto.mode,
          events,
        });
        return created;
      });
      return { ...this.endpointView(row, undefined), secret: minted.secret };
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new DomainError(ErrorCode.CONFLICT, `There is already a ${dto.mode} endpoint for this URL.`, [
          { field: 'url', issue: 'duplicate' },
        ]);
      }
      throw e;
    }
  }

  /**
   * Changes the URL, the events, the description, or switches the endpoint off.
   * Switching off cancels every delivery waiting to be retried — they are kept in
   * the log as `canceled`, and a redrive brings them back once it is on again.
   */
  async update(merchantId: string, userId: string, endpointId: string, dto: UpdateWebhookEndpointDto) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const old = await this.owned(merchantId, endpointId);
    const now = new Date();
    const patch: Partial<typeof webhookEndpoints.$inferInsert> = { updatedAt: now };
    if (dto.url !== undefined) patch.url = checkWebhookUrl(dto.url, old.mode, this.allowLocal);
    if (dto.events !== undefined) patch.events = checkSubscribedEvents(dto.events);
    if (dto.description !== undefined) patch.description = dto.description?.trim() || null;
    if (dto.enabled === false && old.status === 'enabled') {
      patch.status = 'disabled';
      patch.disabledAt = now;
    }
    if (dto.enabled === true && old.status === 'disabled') {
      patch.status = 'enabled';
      patch.disabledAt = null;
      patch.consecutiveFailures = 0;
    }
    try {
      const row = await this.db.transaction(async (tx) => {
        const [updated] = await tx.update(webhookEndpoints).set(patch).where(eq(webhookEndpoints.id, old.id)).returning();
        let canceled = 0;
        if (patch.status === 'disabled') {
          const rows = await tx
            .update(webhookDeliveries)
            .set({ status: 'canceled', nextAttemptAt: null, lastError: 'The endpoint was disabled', updatedAt: now })
            .where(and(eq(webhookDeliveries.endpointId, old.id), eq(webhookDeliveries.status, 'pending')))
            .returning({ id: webhookDeliveries.id });
          canceled = rows.length;
        }
        await audit(tx, merchantId, { kind: 'user', id: userId }, 'webhook.endpoint_updated', old.id, {
          ...(patch.url ? { url: patch.url } : {}),
          ...(patch.events ? { events: patch.events } : {}),
          ...(patch.status ? { status: patch.status, canceledDeliveries: canceled } : {}),
        });
        return updated;
      });
      const stats = await this.stats24h([row.id]);
      return this.endpointView(row, stats.get(row.id));
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new DomainError(ErrorCode.CONFLICT, `There is already a ${old.mode} endpoint for this URL.`, [
          { field: 'url', issue: 'duplicate' },
        ]);
      }
      throw e;
    }
  }

  /** Deletes the endpoint and its delivery log. The event log is untouched. */
  async remove(merchantId: string, userId: string, endpointId: string): Promise<void> {
    await this.access.require(merchantId, userId, 'developers:manage');
    const old = await this.owned(merchantId, endpointId);
    await this.db.transaction(async (tx) => {
      await tx.delete(webhookEndpoints).where(eq(webhookEndpoints.id, old.id));
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'webhook.endpoint_deleted', old.id, { url: old.url, mode: old.mode });
    });
  }

  // --- Secrets ----------------------------------------------------------------------

  /** The signing secret, for pasting into a server. Audited; a live one needs a step-up. */
  async revealSecret(merchantId: string, user: PortalUser, endpointId: string) {
    await this.access.require(merchantId, user.sub, 'developers:manage');
    const row = await this.owned(merchantId, endpointId);
    if (row.mode === 'live' && user.stepUp !== true) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you to see a live signing secret.');
    }
    await audit(this.db, merchantId, { kind: 'user', id: user.sub }, 'webhook.secret_revealed', row.id, {});
    return { secret: open({ ciphertext: row.secretCiphertext, iv: row.secretIv, tag: row.secretTag }, this.secretKey) };
  }

  /**
   * A new signing secret. The old one keeps signing alongside it for
   * `graceHours` (24 by default; 0 if it leaked), so the merchant can deploy the
   * new one without a gap — deliveries carry a `v1=` for each.
   */
  async rotateSecret(merchantId: string, user: PortalUser, endpointId: string, dto: RotateWebhookSecretDto) {
    await this.access.require(merchantId, user.sub, 'developers:manage');
    const old = await this.owned(merchantId, endpointId);
    if (old.mode === 'live' && user.stepUp !== true) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you to rotate a live signing secret.');
    }
    const graceHours = dto.graceHours ?? DEFAULT_ROTATION_GRACE_HOURS;
    const now = new Date();
    const expires = graceHours > 0 ? new Date(now.getTime() + graceHours * 3_600_000) : null;
    const minted = this.mintSecret();
    const row = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(webhookEndpoints)
        .set({
          secretCiphertext: minted.sealed.ciphertext,
          secretIv: minted.sealed.iv,
          secretTag: minted.sealed.tag,
          secretHint: minted.hint,
          prevSecretCiphertext: expires ? old.secretCiphertext : null,
          prevSecretIv: expires ? old.secretIv : null,
          prevSecretTag: expires ? old.secretTag : null,
          prevSecretExpiresAt: expires,
          updatedAt: now,
        })
        .where(eq(webhookEndpoints.id, old.id))
        .returning();
      await audit(tx, merchantId, { kind: 'user', id: user.sub }, 'webhook.secret_rotated', old.id, { graceHours });
      return updated;
    });
    return { ...this.endpointView(row, undefined), secret: minted.secret };
  }

  // --- Sending by hand ----------------------------------------------------------------

  /** A `webhook.test` ping to this endpoint, sent now; answers how it went. */
  async sendTest(merchantId: string, userId: string, endpointId: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const endpoint = await this.owned(merchantId, endpointId);
    if (endpoint.status !== 'enabled') {
      throw new DomainError(ErrorCode.CONFLICT, 'Turn the endpoint on before sending it a test event.');
    }
    const now = new Date();
    const [created] = await this.db
      .insert(webhookDeliveries)
      .values({
        merchantId,
        endpointId: endpoint.id,
        eventId: null,
        eventType: TEST_EVENT_TYPE,
        mode: endpoint.mode,
        kind: 'test',
        status: 'pending',
        nextAttemptAt: now,
        createdBy: userId,
      })
      .returning();
    const after = await this.dispatcher.deliverNow(created.id, now);
    return this.deliveryDetail(after, endpoint);
  }

  /**
   * Sends a delivery's event again, now. A delivery still waiting for its next
   * retry is simply brought forward; one that finished — delivered, dead or
   * cancelled — is repeated as a new delivery (`replay`), so the log keeps both.
   */
  async resend(merchantId: string, userId: string, deliveryId: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const d = await this.ownedDelivery(merchantId, deliveryId);
    const endpoint = await this.owned(merchantId, d.endpointId);
    if (endpoint.status !== 'enabled') {
      throw new DomainError(ErrorCode.CONFLICT, 'Turn the endpoint on before resending to it.');
    }
    const now = new Date();
    let target: DeliveryRow;
    if (d.status === 'pending') {
      target = d;
    } else {
      [target] = await this.db
        .insert(webhookDeliveries)
        .values({
          merchantId,
          endpointId: d.endpointId,
          eventId: d.eventId,
          eventType: d.eventType,
          mode: d.mode,
          kind: d.kind === 'test' ? 'test' : 'replay',
          status: 'pending',
          nextAttemptAt: now,
          replayOf: d.id,
          createdBy: userId,
        })
        .returning();
    }
    await audit(this.db, merchantId, { kind: 'user', id: userId }, 'webhook.delivery_resent', d.id, { delivery: target.id });
    const after = await this.dispatcher.deliverNow(target.id, now);
    return this.deliveryDetail(after, endpoint);
  }

  /**
   * The dead-letter queue, redriven: every event whose delivery to this endpoint
   * died (or was cancelled when it was switched off) and has not since been
   * delivered is queued again, once each, and sent by the dispatcher on its next
   * tick. For after the merchant has fixed their server.
   */
  async redrive(merchantId: string, userId: string, endpointId: string, dto: RedriveWebhookDto) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const endpoint = await this.owned(merchantId, endpointId);
    if (endpoint.status !== 'enabled') {
      throw new DomainError(ErrorCode.CONFLICT, 'Turn the endpoint on before redriving its failed deliveries.');
    }
    const since = dto.since ? new Date(dto.since).toISOString() : '1970-01-01T00:00:00Z';
    const now = new Date().toISOString();
    const rows = (await this.db.execute(sql`
      WITH failed AS (
        SELECT DISTINCT ON (event_id) id, event_id, event_type, mode
        FROM ${webhookDeliveries}
        WHERE endpoint_id = ${endpoint.id}
          AND event_id IS NOT NULL
          AND status IN ('dead', 'canceled')
          AND created_at >= ${since}::timestamptz
        ORDER BY event_id, created_at DESC
      )
      INSERT INTO ${webhookDeliveries} (merchant_id, endpoint_id, event_id, event_type, mode, kind, status, next_attempt_at, replay_of, created_by)
      SELECT ${merchantId}::uuid, ${endpoint.id}::uuid, f.event_id, f.event_type, f.mode, 'replay', 'pending', ${now}::timestamptz, f.id, ${userId}::uuid
      FROM failed f
      WHERE NOT EXISTS (
        SELECT 1 FROM ${webhookDeliveries} later
        WHERE later.endpoint_id = ${endpoint.id}
          AND later.event_id = f.event_id
          AND later.status IN ('succeeded', 'pending')
      )
      LIMIT ${REDRIVE_LIMIT}
      RETURNING id
    `)) as unknown as Array<{ id: string }>;
    await audit(this.db, merchantId, { kind: 'user', id: userId }, 'webhook.redrive', endpoint.id, { queued: rows.length });
    return { queued: rows.length, limit: REDRIVE_LIMIT };
  }

  // --- The delivery log --------------------------------------------------------------

  async deliveries(
    merchantId: string,
    userId: string,
    endpointId: string,
    q: { status?: string; eventType?: string; limit?: string; cursor?: string },
  ) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const endpoint = await this.owned(merchantId, endpointId);
    const limit = parseLimit(q.limit);
    const status = q.status && (WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(q.status) ? q.status : undefined;
    const rows = await this.db
      .select()
      .from(webhookDeliveries)
      .where(
        where(
          eq(webhookDeliveries.endpointId, endpoint.id),
          status ? eq(webhookDeliveries.status, status as DeliveryRow['status']) : undefined,
          q.eventType ? eq(webhookDeliveries.eventType, q.eventType) : undefined,
          keysetWhere(webhookDeliveries.createdAt, webhookDeliveries.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(webhookDeliveries.createdAt, webhookDeliveries.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    return { data: page.data.map((d) => this.deliveryView(d, endpoint)), meta: page.meta };
  }

  async delivery(merchantId: string, userId: string, deliveryId: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const d = await this.ownedDelivery(merchantId, deliveryId);
    const endpoint = await this.owned(merchantId, d.endpointId);
    return this.deliveryDetail(d, endpoint);
  }

  // --- The event log, with what became of each event -----------------------------------

  async eventLog(
    merchantId: string,
    userId: string,
    mode: KeyMode,
    q: { limit?: string; cursor?: string; type?: string; objectId?: string },
  ) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const page = await this.queries.events(merchantId, mode, q);
    const ids = page.data.map((e) => e.id);
    const counts = new Map<string, Record<string, number>>();
    if (ids.length) {
      const rows = await this.db
        .select({ eventId: webhookDeliveries.eventId, status: webhookDeliveries.status, n: sql<number>`count(*)::int` })
        .from(webhookDeliveries)
        .where(inArray(webhookDeliveries.eventId, ids))
        .groupBy(webhookDeliveries.eventId, webhookDeliveries.status);
      for (const r of rows) {
        if (!r.eventId) continue;
        const c = counts.get(r.eventId) ?? { succeeded: 0, pending: 0, dead: 0, canceled: 0 };
        c[r.status] = Number(r.n);
        counts.set(r.eventId, c);
      }
    }
    return {
      data: page.data.map((e) => ({ ...e, deliveries: counts.get(e.id) ?? { succeeded: 0, pending: 0, dead: 0, canceled: 0 } })),
      meta: page.meta,
    };
  }

  async event(merchantId: string, userId: string, eventId: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const [row] = await this.db
      .select()
      .from(merchantEvents)
      .where(and(eq(merchantEvents.id, eventId), eq(merchantEvents.merchantId, merchantId)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Event not found');
    const deliveries = await this.db
      .select({ d: webhookDeliveries, url: webhookEndpoints.url })
      .from(webhookDeliveries)
      .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookDeliveries.endpointId))
      .where(eq(webhookDeliveries.eventId, row.id))
      .orderBy(asc(webhookDeliveries.createdAt));
    return {
      ...eventView(row),
      dispatchedAt: row.dispatchedAt?.toISOString() ?? null,
      deliveries: deliveries.map(({ d, url }) => ({ ...this.deliveryView(d, undefined), endpointUrl: url })),
    };
  }

  // --- Views -----------------------------------------------------------------------

  /**
   * `health` is what the endpoints list shows in its status column: `new` until
   * something has been sent, `failing` while the latest attempts are failing,
   * `healthy` once one succeeds again.
   */
  endpointView(r: EndpointRow, stats: Stats | undefined) {
    const health =
      r.status === 'disabled'
        ? 'disabled'
        : r.consecutiveFailures > 0
          ? 'failing'
          : r.lastSuccessAt
            ? 'healthy'
            : 'new';
    return {
      id: r.id,
      object: 'webhook_endpoint' as const,
      mode: r.mode,
      url: r.url,
      description: r.description,
      events: r.events,
      allEvents: r.events.includes(ALL_EVENTS),
      status: r.status,
      health,
      secretHint: r.secretHint,
      previousSecretExpiresAt: r.prevSecretExpiresAt && r.prevSecretExpiresAt > new Date() ? r.prevSecretExpiresAt.toISOString() : null,
      consecutiveFailures: r.consecutiveFailures,
      lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
      lastFailureAt: r.lastFailureAt?.toISOString() ?? null,
      disabledAt: r.disabledAt?.toISOString() ?? null,
      last24h: stats ?? { succeeded: 0, pending: 0, dead: 0, failedAttempts: 0 },
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  deliveryView(d: DeliveryRow, endpoint: EndpointRow | undefined) {
    return {
      id: d.id,
      object: 'webhook_delivery' as const,
      endpointId: d.endpointId,
      ...(endpoint ? { endpointUrl: endpoint.url } : {}),
      eventId: d.eventId,
      eventType: d.eventType,
      mode: d.mode,
      kind: d.kind,
      status: d.status,
      attempts: d.attempts,
      maxAttempts: MAX_ATTEMPTS,
      nextAttemptAt: d.status === 'pending' ? (d.nextAttemptAt?.toISOString() ?? null) : null,
      lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null,
      lastStatusCode: d.lastStatusCode,
      lastError: d.lastError,
      lastLatencyMs: d.lastLatencyMs,
      deliveredAt: d.deliveredAt?.toISOString() ?? null,
      replayOf: d.replayOf,
      createdAt: d.createdAt.toISOString(),
    };
  }

  /** A delivery with every attempt, and the body that was (or will be) sent. */
  async deliveryDetail(d: DeliveryRow, endpoint: EndpointRow) {
    const attempts = await this.db
      .select()
      .from(webhookAttempts)
      .where(eq(webhookAttempts.deliveryId, d.id))
      .orderBy(asc(webhookAttempts.attempt));
    let event: typeof merchantEvents.$inferSelect | undefined;
    if (d.eventId) [event] = await this.db.select().from(merchantEvents).where(eq(merchantEvents.id, d.eventId));
    return {
      ...this.deliveryView(d, endpoint),
      request: {
        url: endpoint.url,
        body: this.dispatcher.bodyFor(d, endpoint, event),
      },
      attemptLog: attempts.map((a) => ({
        attempt: a.attempt,
        startedAt: a.startedAt.toISOString(),
        latencyMs: a.latencyMs,
        statusCode: a.statusCode,
        error: a.error,
        responseBody: a.responseBody,
      })),
    };
  }

  // --- Helpers ---------------------------------------------------------------------

  private async stats24h(endpointIds: string[]): Promise<Map<string, Stats>> {
    const out = new Map<string, Stats>();
    if (endpointIds.length === 0) return out;
    const since = new Date(Date.now() - 86_400_000);
    const rows = await this.db
      .select({
        endpointId: webhookDeliveries.endpointId,
        succeeded: sql<number>`count(*) FILTER (WHERE ${webhookDeliveries.status} = 'succeeded')::int`,
        pending: sql<number>`count(*) FILTER (WHERE ${webhookDeliveries.status} = 'pending')::int`,
        dead: sql<number>`count(*) FILTER (WHERE ${webhookDeliveries.status} = 'dead')::int`,
      })
      .from(webhookDeliveries)
      .where(and(inArray(webhookDeliveries.endpointId, endpointIds), gte(webhookDeliveries.createdAt, since)))
      .groupBy(webhookDeliveries.endpointId);
    const failures = await this.db
      .select({ endpointId: webhookDeliveries.endpointId, n: sql<number>`count(*)::int` })
      .from(webhookAttempts)
      .innerJoin(webhookDeliveries, eq(webhookDeliveries.id, webhookAttempts.deliveryId))
      .where(
        and(
          inArray(webhookDeliveries.endpointId, endpointIds),
          gte(webhookAttempts.startedAt, since),
          sql`(${webhookAttempts.statusCode} IS NULL OR ${webhookAttempts.statusCode} NOT BETWEEN 200 AND 299)`,
        ),
      )
      .groupBy(webhookDeliveries.endpointId);
    const failed = new Map(failures.map((f) => [f.endpointId, Number(f.n)]));
    for (const r of rows) {
      out.set(r.endpointId, {
        succeeded: Number(r.succeeded),
        pending: Number(r.pending),
        dead: Number(r.dead),
        failedAttempts: failed.get(r.endpointId) ?? 0,
      });
    }
    for (const [id, n] of failed) if (!out.has(id)) out.set(id, { succeeded: 0, pending: 0, dead: 0, failedAttempts: n });
    return out;
  }

  private mintSecret() {
    const secret = `whsec_${randomBase62(32)}`;
    return { secret, sealed: seal(secret, this.secretKey), hint: `whsec_…${secret.slice(-4)}` };
  }

  private assertModeAllowed(merchant: MerchantRow, mode: KeyMode, user: PortalUser) {
    if (mode !== 'live') return;
    if (!merchant.liveEnabledAt) {
      throw new DomainError(ErrorCode.KYB_REQUIRED, 'Live webhooks are available once your business is verified.');
    }
    if (user.stepUp !== true) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'A live endpoint’s secret vouches for real payments: confirm it is you first.');
    }
  }

  private async owned(merchantId: string, endpointId: string): Promise<EndpointRow> {
    if (!isUuid(endpointId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Webhook endpoint not found');
    const [row] = await this.db
      .select()
      .from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.merchantId, merchantId)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Webhook endpoint not found');
    return row;
  }

  private async ownedDelivery(merchantId: string, deliveryId: string): Promise<DeliveryRow> {
    if (!isUuid(deliveryId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Delivery not found');
    const [row] = await this.db
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.merchantId, merchantId)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Delivery not found');
    return row;
  }
}

/** The last 24 hours of deliveries to one endpoint, for its health column. */
export interface Stats {
  succeeded: number;
  pending: number;
  dead: number;
  failedAttempts: number;
}

