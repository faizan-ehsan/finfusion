import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { and, eq, isNull } from 'drizzle-orm';
import { DomainError } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { PaymentsClient } from '../../clients/payments.client.js';
import { CardClient } from '../../clients/card.client.js';
import { ProfileClient } from '../../clients/profile.client.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import {
  merchantEvents,
  merchantMembers,
  merchants,
  outbox,
  webhookAttempts,
  webhookDeliveries,
  webhookEndpoints,
} from '../../db/schema.js';
import { CheckoutSettingsService } from '../../acquiring/settings.service.js';
import { CheckoutSessionsService } from '../../acquiring/sessions.service.js';
import { CustomersService } from '../../acquiring/customers.service.js';
import { SandboxClock } from '../../acquiring/sandbox-clock.js';
import { AcquiringService } from '../../acquiring/acquiring.service.js';
import { RefundsService } from '../../acquiring/refunds.service.js';
import { PaymentQueriesService } from '../../acquiring/payment-queries.service.js';
import { eventView, recordMerchantEvent, type MerchantEventType } from '../../acquiring/events.js';
import { WebhookDispatcher } from '../webhook-dispatcher.js';
import { WebhooksService } from '../webhooks.service.js';
import { WebhooksJob } from '../../jobs/webhooks.job.js';
import { verifyWebhook } from '../signing.js';
import { CLAIM_LEASE_MS, MAX_ATTEMPTS, MAX_ENDPOINTS, retryDelayMs } from '../policy.js';
import {
  closeMerchantDb,
  merchantDb,
  merchantMetrics,
  newId,
  startFakeCard,
  startFakeKyc,
  startFakeMoney,
  startFakePayments,
  startFakeProfile,
  type FakeCard,
  type FakeKyc,
  type FakeMoney,
  type FakePayments,
  type FakeProfile,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

/**
 * Webhooks against a real Postgres and a real HTTP receiver: every byte the
 * dispatcher sends goes over a socket to a server in this file, which checks
 * the signature the way a merchant would.
 */

interface Hit {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}
type Answer = { status: number; body?: string; delayMs?: number; headers?: Record<string, string> };

interface Receiver {
  url: string;
  hits: Hit[];
  respond: (hit: Hit) => Answer;
  close: () => Promise<void>;
}

async function startReceiver(): Promise<Receiver> {
  const r: Receiver = { url: '', hits: [], respond: () => ({ status: 200 }), close: () => Promise.resolve() };
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const hit = { path: req.url ?? '/', headers: req.headers, body: raw };
      r.hits.push(hit);
      const a = r.respond(hit);
      const send = () => {
        if (res.destroyed) return;
        res.writeHead(a.status, { 'content-type': 'text/plain', ...a.headers });
        res.end(a.body ?? 'ok');
      };
      if (a.delayMs) setTimeout(send, a.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  r.url = `http://127.0.0.1:${port}/hooks`;
  r.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return r;
}

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let profile: FakeProfile;
let pay: FakePayments;
let card: FakeCard;
let rx: Receiver;
let merchantsSvc: MerchantsService;
let sessions: CheckoutSessionsService;
let acquiring: AcquiringService;
let dispatcher: WebhookDispatcher;
let webhooks: WebhooksService;
let job: WebhooksJob;
let clock: SandboxClock;

beforeAll(async () => {
  [money, kyc, profile, pay, card, rx] = await Promise.all([
    startFakeMoney(),
    startFakeKyc(),
    startFakeProfile(),
    startFakePayments(),
    startFakeCard(),
    startReceiver(),
  ]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  process.env.PROFILE_SERVICE_URL = profile.url;
  process.env.PAYMENTS_SERVICE_URL = pay.url;
  process.env.CARD_SERVICE_URL = card.url;
  db = await merchantDb();
  const moneyClient = new MoneyClient();
  const metrics = merchantMetrics();
  clock = new SandboxClock();
  const settings = new CheckoutSettingsService(db);
  const customers = new CustomersService(db, new ProfileClient());
  merchantsSvc = new MerchantsService(db, new MerchantAccess(db), moneyClient, new KycClient());
  sessions = new CheckoutSessionsService(db, moneyClient, settings, metrics);
  acquiring = new AcquiringService(db, moneyClient, new PaymentsClient(), new CardClient(), customers, sessions, clock, metrics);
  const queries = new PaymentQueriesService(db, moneyClient, new RefundsService(db, moneyClient, new PaymentsClient(), new CardClient(), metrics), clock);
  dispatcher = new WebhookDispatcher(db, clock, metrics);
  dispatcher.allowLocal = true;
  dispatcher.timeoutMs = 500;
  dispatcher.random = () => 0.5;
  webhooks = new WebhooksService(db, new MerchantAccess(db), dispatcher, queries);
  webhooks.allowLocal = true;
  job = new WebhooksJob(db, dispatcher);

  // The test database outlives a run, and other suites write events with no
  // endpoint to go to. Start from a clean queue, so a batch limit never decides
  // whether this file's own events are reached.
  await db.db.update(merchantEvents).set({ dispatchedAt: new Date() }).where(isNull(merchantEvents.dispatchedAt));
  await db.db
    .update(webhookDeliveries)
    .set({ status: 'canceled', nextAttemptAt: null, lastError: 'left over from an earlier test run' })
    .where(eq(webhookDeliveries.status, 'pending'));
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close(), profile.close(), pay.close(), card.close(), rx.close()]);
  await closeMerchantDb();
});

async function shop(name = 'Hook & Co') {
  const ownerId = newId();
  const created = await merchantsSvc.create(ownerId, { displayName: name, country: 'PK' });
  const [row] = await db.db.select().from(merchants).where(eq(merchants.id, created.id));
  return { m: row, user: { sub: ownerId } };
}

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

/** A separate path per endpoint, so hits can be told apart on the one receiver. */
function at(path: string) {
  return `${rx.url}/${path}`;
}
function hitsFor(path: string) {
  return rx.hits.filter((h) => h.path === `/hooks/${path}`);
}

async function event(merchantId: string, type: MerchantEventType = 'payment.succeeded', mode: 'test' | 'live' = 'test') {
  const objectId = newId();
  await recordMerchantEvent(db.db, { merchantId, mode, type, objectId, data: { id: objectId, amount: '25.00', asset: 'USD' } });
  const [row] = await db.db.select().from(merchantEvents).where(eq(merchantEvents.objectId, objectId));
  return row;
}

async function deliveriesOf(endpointId: string) {
  return db.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, endpointId));
}

async function outboxFor(topic: string, deliveryId: string) {
  const rows = await db.db.select().from(outbox).where(eq(outbox.topic, topic));
  return rows
    .map((r) => (r.payload as { payload: Record<string, unknown> }).payload)
    .filter((p) => p.deliveryId === deliveryId);
}

describe('endpoints', () => {
  it('are created with their secret answered once, and listed with only a hint of it', async () => {
    const { m, user } = await shop();
    const created = await webhooks.create(m.id, user, { url: at('a'), events: ['payment.succeeded'], mode: 'test', description: ' Orders ' });
    expect(created.secret).toMatch(/^whsec_[A-Za-z0-9]{32}$/);
    expect(created).toMatchObject({ object: 'webhook_endpoint', status: 'enabled', health: 'new', description: 'Orders', events: ['payment.succeeded'] });
    expect(created.secretHint).toBe(`whsec_…${created.secret.slice(-4)}`);

    const list = await webhooks.list(m.id, user.sub);
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(created.secret);
    const [row] = await db.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, created.id));
    expect(row.secretCiphertext).not.toContain(created.secret);
    expect((await webhooks.revealSecret(m.id, user, created.id)).secret).toBe(created.secret);
  });

  it('refuses a bad URL, an unknown event, a duplicate URL, and one endpoint too many', async () => {
    const { m, user } = await shop();
    expect((await refusal(webhooks.create(m.id, user, { url: 'http://shop.example/h', events: ['*'], mode: 'test' }))).details).toEqual([
      { field: 'url', issue: 'insecure_url' },
    ]);
    expect((await refusal(webhooks.create(m.id, user, { url: at('x'), events: ['payment.done'], mode: 'test' }))).details).toEqual([
      { field: 'events', issue: 'unknown_type' },
    ]);
    await webhooks.create(m.id, user, { url: at('dup'), events: ['*'], mode: 'test' });
    expect((await refusal(webhooks.create(m.id, user, { url: at('dup'), events: ['*'], mode: 'test' }))).code).toBe('conflict');
    for (let i = 1; i < MAX_ENDPOINTS; i++) await webhooks.create(m.id, user, { url: at(`n${i}`), events: ['*'], mode: 'test' });
    expect((await refusal(webhooks.create(m.id, user, { url: at('one-too-many'), events: ['*'], mode: 'test' }))).code).toBe('limit_exceeded');
  });

  it('live needs a verified business, https, and a step-up — for creating and for the secret', async () => {
    const { m, user } = await shop();
    expect((await refusal(webhooks.create(m.id, { ...user, stepUp: true }, { url: 'https://shop.example/h', events: ['*'], mode: 'live' }))).code).toBe(
      'kyb_required',
    );
    await db.db.update(merchants).set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() }).where(eq(merchants.id, m.id));
    expect((await refusal(webhooks.create(m.id, user, { url: 'https://shop.example/h', events: ['*'], mode: 'live' }))).code).toBe(
      'step_up_required',
    );
    expect((await refusal(webhooks.create(m.id, { ...user, stepUp: true }, { url: at('live'), events: ['*'], mode: 'live' }))).details).toEqual([
      { field: 'url', issue: 'insecure_url' },
    ]);
    const live = await webhooks.create(m.id, { ...user, stepUp: true }, { url: 'https://shop.example/h', events: ['*'], mode: 'live' });
    expect((await refusal(webhooks.revealSecret(m.id, user, live.id))).code).toBe('step_up_required');
    expect((await refusal(webhooks.rotateSecret(m.id, user, live.id, {}))).code).toBe('step_up_required');
    expect((await webhooks.revealSecret(m.id, { ...user, stepUp: true }, live.id)).secret).toBe(live.secret);
  });

  it('belong to their business: a stranger gets a 404, a teammate without developer rights a 403', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('idor'), events: ['*'], mode: 'test' });
    const stranger = await shop('Someone Else');
    expect((await refusal(webhooks.get(stranger.m.id, stranger.user.sub, ep.id))).code).toBe('not_found');
    expect((await refusal(webhooks.get(m.id, stranger.user.sub, ep.id))).code).toBe('not_found');
    const viewer = newId();
    await db.db.insert(merchantMembers).values({ merchantId: m.id, userId: viewer, role: 'viewer' });
    expect((await refusal(webhooks.list(m.id, viewer))).code).toBe('forbidden');
    const developer = newId();
    await db.db.insert(merchantMembers).values({ merchantId: m.id, userId: developer, role: 'developer' });
    expect(await webhooks.list(m.id, developer)).toHaveLength(1);
  });
});

describe('delivery', () => {
  it('sends a signed event the receiver can verify, with the documented headers, and records it', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('signed'), events: ['payment.succeeded'], mode: 'test' });
    const e = await event(m.id);
    await job.runOnce();

    const [hit] = hitsFor('signed');
    expect(hit).toBeDefined();
    expect(hit.headers).toMatchObject({
      'content-type': 'application/json',
      'user-agent': 'FinFusion-Webhooks/1.0',
      'x-ff-event-id': e.id,
      'x-ff-event-type': 'payment.succeeded',
      'x-ff-delivery-attempt': '1',
    });
    expect(hit.body).toBe(JSON.stringify(eventView(e)));
    expect(
      verifyWebhook({
        secret: ep.secret,
        timestamp: hit.headers['x-ff-timestamp'] as string,
        signatureHeader: hit.headers['x-ff-signature'] as string,
        rawBody: hit.body,
      }),
    ).toEqual({ ok: true });

    const [d] = await deliveriesOf(ep.id);
    expect(d).toMatchObject({ status: 'succeeded', attempts: 1, lastStatusCode: 200, lastError: null, nextAttemptAt: null, eventId: e.id });
    expect(hit.headers['x-ff-delivery-id']).toBe(d.id);
    const attempts = await db.db.select().from(webhookAttempts).where(eq(webhookAttempts.deliveryId, d.id));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ attempt: 1, statusCode: 200, error: null, responseBody: 'ok' });
    expect((await webhooks.get(m.id, user.sub, ep.id)).health).toBe('healthy');
    const [delivered] = await outboxFor(Topics.webhook.delivered, d.id);
    expect(delivered).toMatchObject({ eventId: e.id, eventType: 'payment.succeeded', statusCode: 200, attempt: 1, livemode: false });
  });

  it('goes only where it is subscribed, in its own mode, and only to endpoints that existed when it happened', async () => {
    const { m, user } = await shop();
    await db.db.update(merchants).set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() }).where(eq(merchants.id, m.id));
    const refundsOnly = await webhooks.create(m.id, user, { url: at('refunds'), events: ['refund.succeeded'], mode: 'test' });
    const everything = await webhooks.create(m.id, user, { url: at('all'), events: ['*'], mode: 'test' });
    const before = await event(m.id, 'payment.succeeded');
    const later = await webhooks.create(m.id, user, { url: at('later'), events: ['*'], mode: 'test' });
    await event(m.id, 'refund.succeeded');
    await event(m.id, 'payment.succeeded', 'live');

    const first = await dispatcher.fanOut();
    expect(first.events).toBeGreaterThanOrEqual(3);
    expect(await dispatcher.fanOut()).toEqual({ events: 0, deliveries: 0 });

    expect((await deliveriesOf(refundsOnly.id)).map((d) => d.eventType)).toEqual(['refund.succeeded']);
    expect((await deliveriesOf(everything.id)).map((d) => d.eventType).sort()).toEqual(['payment.succeeded', 'refund.succeeded']);
    const forLater = await deliveriesOf(later.id);
    expect(forLater.map((d) => d.eventType)).toEqual(['refund.succeeded']);
    expect(forLater.some((d) => d.eventId === before.id)).toBe(false);
  });

  it('retries on the schedule, then dead-letters after the last attempt and tells the team', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('down'), events: ['*'], mode: 'test' });
    rx.respond = (h) => (h.path === '/hooks/down' ? { status: 503, body: 'maintenance' } : { status: 200 });
    try {
      await event(m.id);
      let now = new Date();
      await job.runOnce(now);
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        const [d] = await deliveriesOf(ep.id);
        expect(d).toMatchObject({ status: 'pending', attempts: attempt, lastStatusCode: 503, lastError: 'HTTP 503' });
        const wait = retryDelayMs(attempt, clock.dayLengthSeconds, () => 0.5)!;
        expect(d.nextAttemptAt!.getTime() - now.getTime()).toBe(wait);
        // Not a moment early.
        await dispatcher.dispatchDue(new Date(now.getTime() + wait - 1));
        expect((await deliveriesOf(ep.id))[0].attempts).toBe(attempt);
        now = new Date(now.getTime() + wait);
        await dispatcher.dispatchDue(now);
      }
      const [dead] = await deliveriesOf(ep.id);
      expect(dead).toMatchObject({ status: 'dead', attempts: MAX_ATTEMPTS, nextAttemptAt: null });
      expect(hitsFor('down')).toHaveLength(MAX_ATTEMPTS);
      expect(hitsFor('down').map((h) => h.headers['x-ff-delivery-attempt'])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
      const attempts = await db.db.select().from(webhookAttempts).where(eq(webhookAttempts.deliveryId, dead.id));
      expect(attempts).toHaveLength(MAX_ATTEMPTS);
      expect(attempts.every((a) => a.statusCode === 503 && a.responseBody === 'maintenance')).toBe(true);

      const [failed] = await outboxFor(Topics.webhook.failed, dead.id);
      expect(failed).toMatchObject({
        ownerUserId: m.ownerUserId,
        merchantName: 'Hook & Co',
        endpointUrl: at('down'),
        attempts: MAX_ATTEMPTS,
        lastStatusCode: 503,
        error: 'HTTP 503',
        livemode: false,
      });
      const view = await webhooks.get(m.id, user.sub, ep.id);
      expect(view).toMatchObject({ health: 'failing', consecutiveFailures: MAX_ATTEMPTS });
      expect(view.last24h).toMatchObject({ dead: 1, failedAttempts: MAX_ATTEMPTS });
    } finally {
      rx.respond = () => ({ status: 200 });
    }
  });

  it('is healthy again after one success, and a dead delivery can be resent as a replay', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('flaky'), events: ['*'], mode: 'test' });
    rx.respond = (h) => (h.path === '/hooks/flaky' ? { status: 500 } : { status: 200 });
    await event(m.id);
    await job.runOnce();
    const [first] = await deliveriesOf(ep.id);
    expect(first.status).toBe('pending');

    // Waiting for a retry: a resend brings it forward rather than duplicating it.
    rx.respond = () => ({ status: 200 });
    const resent = await webhooks.resend(m.id, user.sub, first.id);
    expect(resent).toMatchObject({ id: first.id, status: 'succeeded', attempts: 2, kind: 'event' });
    expect(resent.attemptLog.map((a) => a.statusCode)).toEqual([500, 200]);
    expect((await webhooks.get(m.id, user.sub, ep.id)).health).toBe('healthy');

    // Finished: a resend is a new delivery that points at the one it repeats.
    const again = await webhooks.resend(m.id, user.sub, first.id);
    expect(again).toMatchObject({ kind: 'replay', status: 'succeeded', attempts: 1, replayOf: first.id, eventId: first.eventId });
    expect(again.id).not.toBe(first.id);
    const replayHits = hitsFor('flaky').slice(-1);
    expect(replayHits[0].headers['x-ff-event-id']).toBe(first.eventId);
    expect(replayHits[0].headers['x-ff-delivery-id']).toBe(again.id);
  });

  it('redrives each dead event once, and not one delivered since', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('dlq'), events: ['*'], mode: 'test' });
    const events = [await event(m.id), await event(m.id), await event(m.id)];
    await dispatcher.fanOut();
    // Dead-letter all three directly; the schedule itself is the test above.
    await db.db
      .update(webhookDeliveries)
      .set({ status: 'dead', attempts: MAX_ATTEMPTS, nextAttemptAt: null, lastError: 'HTTP 503' })
      .where(eq(webhookDeliveries.endpointId, ep.id));
    const [one] = (await deliveriesOf(ep.id)).filter((d) => d.eventId === events[0].id);
    await webhooks.resend(m.id, user.sub, one.id);

    const out = await webhooks.redrive(m.id, user.sub, ep.id, {});
    expect(out.queued).toBe(2);
    expect((await webhooks.redrive(m.id, user.sub, ep.id, {})).queued).toBe(0);
    await dispatcher.dispatchDue();
    const all = await deliveriesOf(ep.id);
    for (const e of events) {
      expect(all.filter((d) => d.eventId === e.id && d.status === 'succeeded'), e.id).toHaveLength(1);
    }
  });

  it('switching an endpoint off cancels what is waiting; on again, new events flow', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('pause'), events: ['*'], mode: 'test' });
    rx.respond = (h) => (h.path === '/hooks/pause' ? { status: 500 } : { status: 200 });
    try {
      await event(m.id);
      await job.runOnce();
      const off = await webhooks.update(m.id, user.sub, ep.id, { enabled: false });
      expect(off).toMatchObject({ status: 'disabled', health: 'disabled' });
      const [canceled] = await deliveriesOf(ep.id);
      expect(canceled).toMatchObject({ status: 'canceled', nextAttemptAt: null, lastError: 'The endpoint was disabled' });
      await event(m.id);
      await dispatcher.fanOut();
      expect(await deliveriesOf(ep.id)).toHaveLength(1);
      expect((await refusal(webhooks.sendTest(m.id, user.sub, ep.id))).code).toBe('conflict');

      rx.respond = () => ({ status: 200 });
      const on = await webhooks.update(m.id, user.sub, ep.id, { enabled: true, events: ['payment.succeeded'], url: at('pause2') });
      expect(on).toMatchObject({ status: 'enabled', consecutiveFailures: 0, url: at('pause2'), events: ['payment.succeeded'] });
      await event(m.id);
      await job.runOnce();
      expect((await deliveriesOf(ep.id)).filter((d) => d.status === 'succeeded')).toHaveLength(1);
      expect(hitsFor('pause2')).toHaveLength(1);
    } finally {
      rx.respond = () => ({ status: 200 });
    }
  });

  it('signs with both secrets during a rotation, and only the new one after it — or at once with no grace', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('rotate'), events: ['*'], mode: 'test' });
    const rotated = await webhooks.rotateSecret(m.id, user, ep.id, { graceHours: 24 });
    expect(rotated.secret).not.toBe(ep.secret);
    expect(rotated.previousSecretExpiresAt).not.toBeNull();
    const ping = await webhooks.sendTest(m.id, user.sub, ep.id);
    expect(ping.status).toBe('succeeded');
    const hit = hitsFor('rotate').at(-1)!;
    const check = (secret: string) =>
      verifyWebhook({ secret, timestamp: hit.headers['x-ff-timestamp'] as string, signatureHeader: hit.headers['x-ff-signature'] as string, rawBody: hit.body });
    expect(check(rotated.secret).ok).toBe(true);
    expect(check(ep.secret).ok).toBe(true);

    const [row] = await db.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, ep.id));
    expect(dispatcher.secretsFor(row, new Date(Date.now() + 25 * 3_600_000))).toHaveLength(1);

    const hard = await webhooks.rotateSecret(m.id, user, ep.id, { graceHours: 0 });
    expect(hard.previousSecretExpiresAt).toBeNull();
    await webhooks.sendTest(m.id, user.sub, ep.id);
    const last = hitsFor('rotate').at(-1)!;
    // One `v1=` — beside the leading `t=` (doc 12 §7) — once the old secret is gone.
    const parts = (last.headers['x-ff-signature'] as string).split(',').map((p) => p.trim());
    expect(parts[0]).toMatch(/^t=\d+$/);
    expect(parts.filter((p) => p.startsWith('v1='))).toHaveLength(1);
  });

  it('answers a test ping with its attempt log and the body it sent', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('ping'), events: ['payment.succeeded'], mode: 'test' });
    const ping = await webhooks.sendTest(m.id, user.sub, ep.id);
    expect(ping).toMatchObject({ kind: 'test', eventType: 'webhook.test', status: 'succeeded', eventId: null, attempts: 1 });
    expect(JSON.parse(ping.request.body)).toMatchObject({ id: ping.id, type: 'webhook.test', objectId: ep.id, mode: 'test' });
    expect(ping.attemptLog).toHaveLength(1);
    const detail = await webhooks.delivery(m.id, user.sub, ping.id);
    expect(detail.attemptLog[0].statusCode).toBe(200);
    // A failing ping gets one try and tells nobody: the person who sent it is looking.
    rx.respond = (h) => (h.path === '/hooks/ping' ? { status: 404 } : { status: 200 });
    try {
      const failed = await webhooks.sendTest(m.id, user.sub, ep.id);
      expect(failed).toMatchObject({ status: 'dead', lastStatusCode: 404, attempts: 1, nextAttemptAt: null });
      expect(await outboxFor(Topics.webhook.failed, failed.id)).toEqual([]);
    } finally {
      rx.respond = () => ({ status: 200 });
    }
  });

  it('records a timeout and a redirect as failures with a reason a person can act on', async () => {
    const { m, user } = await shop();
    const slow = await webhooks.create(m.id, user, { url: at('slow'), events: ['*'], mode: 'test' });
    const moved = await webhooks.create(m.id, user, { url: at('moved'), events: ['*'], mode: 'test' });
    rx.respond = (h) =>
      h.path === '/hooks/slow'
        ? { status: 200, delayMs: 1_500 }
        : h.path === '/hooks/moved'
          ? { status: 301, headers: { location: 'https://shop.example/new-hooks' } }
          : { status: 200 };
    try {
      const timedOut = await webhooks.sendTest(m.id, user.sub, slow.id);
      expect(timedOut).toMatchObject({ status: 'dead', lastStatusCode: null, lastError: 'No response within 0.5s' });
      const redirected = await webhooks.sendTest(m.id, user.sub, moved.id);
      expect(redirected.lastStatusCode).toBe(301);
      expect(redirected.lastError).toMatch(/redirect to https:\/\/shop\.example\/new-hooks — webhooks do not follow redirects/);
    } finally {
      rx.respond = () => ({ status: 200 });
    }
  });

  it('a delivery claimed by a dispatcher that died comes back when its lease runs out', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('lease'), events: ['*'], mode: 'test' });
    await event(m.id);
    await dispatcher.fanOut();
    const now = new Date();
    // What a claim leaves behind when the process dies before recording.
    await db.db
      .update(webhookDeliveries)
      .set({ attempts: 1, lastAttemptAt: now, nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS) })
      .where(eq(webhookDeliveries.endpointId, ep.id));
    await dispatcher.dispatchDue(new Date(now.getTime() + CLAIM_LEASE_MS - 1));
    expect((await deliveriesOf(ep.id))[0].status).toBe('pending');
    await dispatcher.dispatchDue(new Date(now.getTime() + CLAIM_LEASE_MS));
    expect((await deliveriesOf(ep.id))[0]).toMatchObject({ status: 'succeeded', attempts: 2 });
  });

  it('a real test-mode payment reaches the endpoint as payment.succeeded', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('real'), events: ['payment.succeeded', 'checkout.session.completed'], mode: 'test' });
    const s = await sessions.create(m, 'test', { amount: '12.50' }, { source: 'api', createdBy: { kind: 'user', id: user.sub } });
    await acquiring.testPay(s.id, { method: 'wallet', outcome: 'succeed' });
    await job.runOnce();
    const types = hitsFor('real').map((h) => JSON.parse(h.body) as { type: string; data: Record<string, unknown> });
    expect(types.map((t) => t.type).sort()).toEqual(['checkout.session.completed', 'payment.succeeded']);
    expect(types.find((t) => t.type === 'payment.succeeded')!.data).toMatchObject({ amount: '12.50', status: 'succeeded' });
    expect((await deliveriesOf(ep.id)).every((d) => d.status === 'succeeded')).toBe(true);
  });
});

describe('the job', () => {
  it('runs a pass on its tick under the leader lock, and stops with the module', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('tick'), events: ['*'], mode: 'test' });
    await event(m.id);
    await (job as unknown as { tick: () => Promise<void> }).tick();
    expect((await deliveriesOf(ep.id))[0]?.status).toBe('succeeded');
    job.onModuleInit();
    job.onModuleDestroy();
  });
});

describe('the event log', () => {
  it('shows what became of each event, and one event with every delivery made of it', async () => {
    const { m, user } = await shop();
    const ok = await webhooks.create(m.id, user, { url: at('log-ok'), events: ['*'], mode: 'test' });
    await webhooks.create(m.id, user, { url: at('log-bad'), events: ['*'], mode: 'test' });
    rx.respond = (h) => (h.path === '/hooks/log-bad' ? { status: 500 } : { status: 200 });
    try {
      const e = await event(m.id, 'refund.succeeded');
      await job.runOnce();
      const log = await webhooks.eventLog(m.id, user.sub, 'test', { type: 'refund.succeeded' });
      expect(log.data[0]).toMatchObject({ id: e.id, deliveries: { succeeded: 1, pending: 1, dead: 0, canceled: 0 } });
      const one = await webhooks.event(m.id, user.sub, e.id);
      expect(one.deliveries.map((d) => d.status).sort()).toEqual(['pending', 'succeeded']);
      expect(one.dispatchedAt).not.toBeNull();
      const page = await webhooks.deliveries(m.id, user.sub, ok.id, { status: 'succeeded' });
      expect(page.data.map((d) => d.eventId)).toEqual([e.id]);
      expect((await refusal(webhooks.event(m.id, user.sub, newId()))).code).toBe('not_found');
      expect(webhooks.eventTypes().map((t) => t.type)).toContain('payment.succeeded');
    } finally {
      rx.respond = () => ({ status: 200 });
    }
  });

  it('deleting an endpoint keeps the events and drops its deliveries; old final deliveries are swept', async () => {
    const { m, user } = await shop();
    const ep = await webhooks.create(m.id, user, { url: at('gone'), events: ['*'], mode: 'test' });
    const e = await event(m.id);
    await job.runOnce();
    const [d] = await deliveriesOf(ep.id);
    await db.db.update(webhookDeliveries).set({ updatedAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(webhookDeliveries.id, d.id));
    expect(await dispatcher.sweep()).toBeGreaterThanOrEqual(1);
    expect(await deliveriesOf(ep.id)).toHaveLength(0);

    await webhooks.remove(m.id, user.sub, ep.id);
    expect((await refusal(webhooks.get(m.id, user.sub, ep.id))).code).toBe('not_found');
    const [still] = await db.db.select().from(merchantEvents).where(and(eq(merchantEvents.id, e.id), eq(merchantEvents.merchantId, m.id)));
    expect(still).toBeDefined();
  });
});
