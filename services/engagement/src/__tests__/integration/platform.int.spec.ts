import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { AdvisoryLock } from '@finfusion/persistence';
import { IdempotencyService, stableJson } from '../../common/idempotency.service.js';
import { EngagementOutboxRelay, MAX_ATTEMPTS, stringVars } from '../../events/outbox.relay.js';
import { AgentsJob } from '../../jobs/agents.job.js';
import { LoansJob } from '../../jobs/loans.job.js';
import { RewardsJob } from '../../jobs/rewards.job.js';
import type { AgentsService } from '../../agents/agents.service.js';
import type { CashService } from '../../agents/cash.service.js';
import type { LoansService } from '../../loans/loans.service.js';
import type { RewardsService } from '../../rewards/rewards.service.js';
import type { ProgramsService } from '../../rewards/programs.service.js';
import type { RewardLedger } from '../../rewards/reward-ledger.js';
import type { EngagementMetrics } from '../../metrics/engagement.metrics.js';
import { apiIdempotency, outbox } from '../../db/schema.js';
import {
  closeEngagementDb,
  engagementDb,
  engagementMetrics,
  newId,
  startFakeNotify,
  type EngagementHandleDb,
  type FakeNotify,
} from './harness.js';

/**
 * The service's plumbing, against real Postgres: the idempotency store every
 * money-moving POST goes through (doc 12 §2), the outbox relay that tells
 * people what happened, and the three workers' ticks — that each takes its
 * leader lock, runs its steps in order, survives a failing step, gives the lock
 * back, and never runs twice at once.
 */

let db: EngagementHandleDb;
let notify: FakeNotify;
let idem: IdempotencyService;

beforeAll(async () => {
  notify = await startFakeNotify();
  process.env.NOTIFICATION_SERVICE_URL = notify.url;
  db = await engagementDb();
  idem = new IdempotencyService(db);
}, 60_000);

afterAll(async () => {
  await notify.close();
  await closeEngagementDb();
});

async function refusal(p: Promise<unknown>): Promise<DomainError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

// --- Idempotency ----------------------------------------------------------------------

describe('idempotency (doc 12 §2)', () => {
  const scope = () => ({ userId: newId(), route: 'test.money' });

  it('requires a key on money routes, and runs without one elsewhere', async () => {
    const work = vi.fn(async () => 'ran');
    const e = await refusal(idem.run(scope(), undefined, {}, work, { required: true }));
    expect(e.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(e.details?.[0]).toMatchObject({ field: 'idempotency-key', issue: 'required' });
    expect(await idem.run(scope(), undefined, {}, work, { required: false })).toBe('ran');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('refuses a malformed key', async () => {
    for (const bad of ['short', 'has space in it', 'x'.repeat(256), 'emoji-🙂-key']) {
      const e = await refusal(idem.run(scope(), bad, {}, async () => 1, { required: true }));
      expect(e.details?.[0]).toMatchObject({ issue: 'malformed' });
    }
  });

  it('answers a retry with the first answer, without running the work again', async () => {
    const s = scope();
    const work = vi.fn(async () => ({ id: 'op-1', status: 'posted', amount: '5000.00' }));
    const first = await idem.run(s, 'retry-key-0001', { amount: '5000', customer: '@a' }, work, { required: true });
    // The same body with its keys in another order is the same request.
    const again = await idem.run(s, 'retry-key-0001', { customer: '@a', amount: '5000' }, work, { required: true });
    expect(again).toEqual(first);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('refuses the same key with a different body — guessing which was meant would be a second payment', async () => {
    const s = scope();
    await idem.run(s, 'reuse-key-0001', { amount: '100' }, async () => 'ok', { required: true });
    const e = await refusal(idem.run(s, 'reuse-key-0001', { amount: '200' }, async () => 'ok', { required: true }));
    expect(e.code).toBe(ErrorCode.IDEMPOTENCY_CONFLICT);
  });

  it('keeps keys apart per person and per route', async () => {
    const userId = newId();
    const work = vi.fn(async () => 'ran');
    await idem.run({ userId, route: 'a' }, 'shared-key-001', {}, work, { required: true });
    await idem.run({ userId, route: 'b' }, 'shared-key-001', {}, work, { required: true });
    await idem.run({ userId: newId(), route: 'a' }, 'shared-key-001', {}, work, { required: true });
    expect(work).toHaveBeenCalledTimes(3);
  });

  it('stores a refusal as the answer and replays it', async () => {
    const s = scope();
    const work = vi.fn(async () => {
      throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, 'Not enough float', [{ field: 'amount', issue: 'insufficient' }]);
    });
    const first = await refusal(idem.run(s, 'refused-key-01', { amount: '1' }, work, { required: true }));
    const again = await refusal(idem.run(s, 'refused-key-01', { amount: '1' }, work, { required: true }));
    expect(again.code).toBe(first.code);
    expect(again.message).toBe('Not enough float');
    expect(again.details).toEqual([{ field: 'amount', issue: 'insufficient' }]);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('does not store a step-up refusal: the same request runs once the person has confirmed', async () => {
    const s = scope();
    const work = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you'))
      .mockResolvedValueOnce('posted');
    expect((await refusal(idem.run(s, 'stepup-key-01', {}, work, { required: true }))).code).toBe(ErrorCode.STEP_UP_REQUIRED);
    expect(await idem.run(s, 'stepup-key-01', {}, work, { required: true })).toBe('posted');
  });

  it('releases the key on an outage, so the retry runs', async () => {
    const s = scope();
    const work = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce('posted');
    await expect(idem.run(s, 'outage-key-001', {}, work, { required: true })).rejects.toThrow('ECONNRESET');
    expect(await idem.run(s, 'outage-key-001', {}, work, { required: true })).toBe('posted');

    const unavailable = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new DomainError(ErrorCode.SERVICE_UNAVAILABLE, 'ledger down'))
      .mockResolvedValueOnce('posted');
    await refusal(idem.run(s, 'outage-key-002', {}, unavailable, { required: true }));
    expect(await idem.run(s, 'outage-key-002', {}, unavailable, { required: true })).toBe('posted');
  });

  it('says "still processing" to a second request while the first is running', async () => {
    const s = scope();
    let finish!: () => void;
    const slow = idem.run(s, 'inflight-key-1', {}, () => new Promise<string>((r) => (finish = () => r('done'))), { required: true });
    await vi.waitFor(async () => {
      const [row] = await db.db.select().from(apiIdempotency).where(and(eq(apiIdempotency.userId, s.userId), eq(apiIdempotency.key, 'inflight-key-1')));
      expect(row).toBeDefined();
    });
    const e = await refusal(idem.run(s, 'inflight-key-1', {}, async () => 'second', { required: true }));
    expect(e.code).toBe(ErrorCode.CONFLICT);
    expect(e.details?.[0]).toMatchObject({ issue: 'in_progress' });
    finish();
    expect(await slow).toBe('done');
  });

  it('drops answers past the retention window, and only those', async () => {
    const s = scope();
    await idem.run(s, 'old-answer-001', {}, async () => 'x', { required: true });
    await idem.run(s, 'new-answer-001', {}, async () => 'y', { required: true });
    await db.db
      .update(apiIdempotency)
      .set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(and(eq(apiIdempotency.userId, s.userId), eq(apiIdempotency.key, 'old-answer-001')));
    expect(await idem.sweep()).toBeGreaterThanOrEqual(1);
    const left = await db.db.select({ key: apiIdempotency.key }).from(apiIdempotency).where(eq(apiIdempotency.userId, s.userId));
    expect(left.map((r) => r.key)).toEqual(['new-answer-001']);
  });

  it('fingerprints bodies canonically', () => {
    expect(stableJson({ b: 1, a: [2, { d: null, c: 'x' }], skip: undefined })).toBe('{"a":[2,{"c":"x","d":null}],"b":1}');
    expect(stableJson(undefined)).toBe('null');
    expect(stableJson('5000')).toBe('"5000"');
  });
});

// --- The outbox relay -------------------------------------------------------------------

describe('the outbox relay', () => {
  let metrics: EngagementMetrics;
  let relay: EngagementOutboxRelay;

  beforeAll(async () => {
    metrics = engagementMetrics();
    relay = new EngagementOutboxRelay(db, metrics);
    // The other suites leave their outbox rows unpublished (nothing drains
    // them there); mark that backlog delivered so this suite's rows are the
    // oldest pending ones the relay sees.
    await db.db.update(outbox).set({ publishedAt: new Date() }).where(isNull(outbox.publishedAt));
  });

  const envelope = (topic: string, payload: Record<string, unknown>) => ({ id: newId(), topic, occurredAt: new Date().toISOString(), payload });
  async function put(topic: string, payload: Record<string, unknown>, attempts = 0): Promise<string> {
    const [row] = await db.db.insert(outbox).values({ topic, payload: envelope(topic, payload), attempts }).returning({ id: outbox.id });
    return row.id;
  }
  const rowOf = async (id: string) => (await db.db.select().from(outbox).where(eq(outbox.id, id)))[0];

  it('tells each person in their own words, and marks events with no audience published without a send', async () => {
    const customer = newId();
    const borrower = newId();
    const quiet = await put('agent.float.topped_up', { ownerUserId: newId() });
    const cashIn = await put(Topics.agent.cashInCompleted, { customerUserId: customer, amount: '5000.00', agentName: 'Raza Store', kind: 'cash_in' });
    const closed = await put(Topics.loan.repaid, { userId: borrower, fullyRepaid: true, outstanding: 0 });
    const before = notify.sent.length;

    const { published, failed } = await relay.drain();
    expect(failed).toBe(0);
    expect(published).toBeGreaterThanOrEqual(2);
    expect((await rowOf(quiet)).publishedAt).not.toBeNull();
    expect((await rowOf(cashIn)).publishedAt).not.toBeNull();
    const sent = notify.sent.slice(before);
    expect(sent.find((s) => s.userId === customer)).toMatchObject({
      templateKey: 'agent.cashin_received',
      vars: { amount: '5000.00', agentName: 'Raza Store', kind: 'cash in' },
    });
    expect(sent.find((s) => s.userId === borrower)).toMatchObject({ templateKey: 'loan.closed', vars: { fullyRepaid: 'yes', outstanding: '0' } });
    expect((await rowOf(closed)).publishedAt).not.toBeNull();
  });

  it('counts a failed delivery, keeps the row, and delivers it on the next drain', async () => {
    const userId = newId();
    const id = await put(Topics.cashback.granted, { userId, amount: '150.00' });
    notify.failNext.count = 1;
    const first = await relay.drain();
    expect(first.failed).toBe(1);
    const failedRow = await rowOf(id);
    expect(failedRow.publishedAt).toBeNull();
    expect(failedRow.attempts).toBe(1);
    expect(failedRow.lastError).toMatch(/503/);

    const second = await relay.drain();
    expect(second.published).toBeGreaterThanOrEqual(1);
    const done = await rowOf(id);
    expect(done.publishedAt).not.toBeNull();
    expect(done.lastError).toBeNull();
    expect(notify.sent.filter((s) => s.userId === userId)).toHaveLength(1);
  });

  it('leaves a dead-lettered row alone and reports it on the gauges', async () => {
    const userId = newId();
    const dead = await put(Topics.loan.defaulted, { userId }, MAX_ATTEMPTS);
    await (relay as unknown as { tick(): Promise<void> }).tick();
    expect((await rowOf(dead)).publishedAt).toBeNull();
    expect(notify.sent.some((s) => s.userId === userId)).toBe(false);
    const deadGauge = await metrics.outboxDeadLettered.get();
    expect(deadGauge.values[0]?.value).toBeGreaterThanOrEqual(1);
    const pendingGauge = await metrics.outboxPending.get();
    expect(pendingGauge.values[0]?.value).toBe(0);
    // Out of the way of the next suite's gauges.
    await db.db.update(outbox).set({ publishedAt: new Date() }).where(inArray(outbox.id, [dead]));
  });

  it('chooses the words from the payload, and tells nobody when there is no one to tell', () => {
    const r = relay.recipients.bind(relay);
    expect(r(Topics.agent.statusChanged, { ownerUserId: 'o', change: 'approved' })).toEqual([{ userId: 'o', template: 'agent.approved' }]);
    expect(r(Topics.agent.statusChanged, { ownerUserId: 'o', change: 'something_new' })).toEqual([]);
    expect(r(Topics.agent.floatTransferred, { subAgentOwnerUserId: 's', direction: 'recall' })).toEqual([{ userId: 's', template: 'agent.float_recalled' }]);
    expect(r(Topics.agent.floatTransferred, { subAgentOwnerUserId: 's', direction: 'distribute' })).toEqual([{ userId: 's', template: 'agent.float_received' }]);
    expect(r(Topics.loan.repaid, { userId: 'b', fullyRepaid: false })).toEqual([{ userId: 'b', template: 'loan.repaid' }]);
    expect(r(Topics.referral.completed, { inviterUserId: 'i', inviteeUserId: 'n' }).map((x) => x.template)).toEqual([
      'referral.inviter_rewarded',
      'referral.invitee_rewarded',
    ]);
    expect(r(Topics.cashback.granted, { userId: '' })).toEqual([]);
    expect(r('no.such.topic', { userId: 'u' })).toEqual([]);
  });

  it('renders template variables as a person would read them', () => {
    expect(stringVars({ kind: 'super_agent', n: 3, big: 10n, ok: false, gone: null, nested: { a: 1 } })).toEqual({
      kind: 'super agent',
      n: '3',
      big: '10',
      ok: 'no',
    });
  });

  it('starts and stops its timer', () => {
    const r = new EngagementOutboxRelay(db);
    r.onModuleInit();
    r.onModuleDestroy();
  });
});

// --- The workers --------------------------------------------------------------------------

/** A mock whose calls are recorded in one shared order, to check the tick's sequence. */
function stepper(order: string[]) {
  return (name: string, value: unknown = 0) => vi.fn(async () => {
    order.push(name);
    return value;
  });
}

describe('the agents job', () => {
  function job() {
    const order: string[] = [];
    const step = stepper(order);
    const rebuilt: unknown[] = [];
    const agents = {
      reconcile: vi.fn(async (_now: Date, rebuild: (row: unknown) => unknown) => {
        order.push('reconcile');
        rebuilt.push(await rebuild({ id: 'row-1' }));
        return 1;
      }),
      rebuildEntry: vi.fn(() => 'entry'),
      refreshGauges: step('gauges'),
    };
    const cash = { expireCodes: step('expire', 2), syncFeed: step('feed', 3) };
    const idempotency = { sweep: step('sweep') };
    const j = new AgentsJob(db, agents as unknown as AgentsService, cash as unknown as CashService, idempotency as unknown as IdempotencyService);
    return { j, order, agents, cash, idempotency, rebuilt };
  }

  it('expires codes, finishes pending operations, tells payments, then refreshes gauges once a minute', async () => {
    const { j, order, agents, rebuilt } = job();
    const t0 = new Date();
    await j.tick(t0);
    expect(order).toEqual(['expire', 'reconcile', 'feed', 'gauges', 'sweep']);
    expect(agents.rebuildEntry).toHaveBeenCalledWith({ id: 'row-1' });
    expect(rebuilt).toEqual(['entry']);

    order.length = 0;
    await j.tick(new Date(t0.getTime() + 30_000));
    expect(order).toEqual(['expire', 'reconcile', 'feed']);
    order.length = 0;
    await j.tick(new Date(t0.getTime() + 61_000));
    expect(order).toEqual(['expire', 'reconcile', 'feed', 'gauges', 'sweep']);
  });

  it('survives a failing step and gives the lock back', async () => {
    const { j, cash, order } = job();
    cash.expireCodes.mockRejectedValueOnce(new Error('db hiccup'));
    await expect(j.tick()).resolves.toBeUndefined();
    expect(order).toEqual([]);
    await j.tick();
    expect(order[0]).toBe('expire');
  });

  it('does nothing while another instance holds the leader lock', async () => {
    const { j, order } = job();
    const other = new AdvisoryLock(() => db.client, 0x0707_0002);
    expect(await other.tryAcquire()).toBe(true);
    try {
      await j.tick();
      expect(order).toEqual([]);
    } finally {
      await other.release();
    }
    await j.tick();
    expect(order.length).toBeGreaterThan(0);
  });

  it('never runs two ticks at once', async () => {
    const { j, cash } = job();
    let release!: () => void;
    cash.expireCodes.mockImplementationOnce(() => new Promise((r) => (release = () => r(0))));
    const first = j.tick();
    await vi.waitFor(() => expect(cash.expireCodes).toHaveBeenCalledTimes(1));
    await j.tick();
    expect(cash.expireCodes).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('starts and stops its timer', () => {
    const { j } = job();
    j.onModuleInit();
    j.onModuleDestroy();
  });
});

describe('the loans job', () => {
  it('posts what an outage left, marks overdue, defaults, then refreshes the gauges', async () => {
    const order: string[] = [];
    const step = stepper(order);
    const loans = { reconcile: step('reconcile', 1), markOverdue: step('overdue', 2), defaultDue: step('default', 1), refreshGauges: step('gauges') };
    const j = new LoansJob(db, loans as unknown as LoansService);
    const now = new Date();
    await j.tick(now);
    expect(order).toEqual(['reconcile', 'overdue', 'default', 'gauges']);
    expect(loans.markOverdue).toHaveBeenCalledWith(now);
    expect(loans.defaultDue).toHaveBeenCalledWith(now);

    order.length = 0;
    loans.markOverdue.mockRejectedValueOnce(new Error('ledger down'));
    await expect(j.tick()).resolves.toBeUndefined();
    expect(order).toEqual(['reconcile']);

    order.length = 0;
    const other = new AdvisoryLock(() => db.client, 0x0707_0004);
    expect(await other.tryAcquire()).toBe(true);
    await j.tick();
    await other.release();
    expect(order).toEqual([]);

    j.onModuleInit();
    j.onModuleDestroy();
  });
});

describe('the rewards job', () => {
  it('retries events, then posts pending grants with the follow-up the request path would have done', async () => {
    const order: string[] = [];
    const step = stepper(order);
    const rewards = { retryEvents: step('events', 2), afterGrant: step('afterGrant') };
    const programs = { afterReconciledGrant: step('afterReconciledGrant') };
    const ledger = {
      reconcile: vi.fn(async (_now: Date, after: (exec: unknown, grant: unknown, campaign: unknown) => Promise<void>) => {
        order.push('reconcile');
        await after('exec', { id: 'grant-1' }, { id: 'campaign-1' });
        return 1;
      }),
    };
    const j = new RewardsJob(db, rewards as unknown as RewardsService, programs as unknown as ProgramsService, ledger as unknown as RewardLedger);
    await j.tick();
    expect(order).toEqual(['events', 'reconcile', 'afterGrant', 'afterReconciledGrant']);
    expect(rewards.afterGrant).toHaveBeenCalledWith('exec', { id: 'grant-1' }, { id: 'campaign-1' });
    expect(programs.afterReconciledGrant).toHaveBeenCalledWith('exec', { id: 'grant-1' });

    order.length = 0;
    rewards.retryEvents.mockRejectedValueOnce(new Error('db hiccup'));
    await expect(j.tick()).resolves.toBeUndefined();
    expect(order).toEqual([]);

    const other = new AdvisoryLock(() => db.client, 0x0707_0003);
    expect(await other.tryAcquire()).toBe(true);
    await j.tick();
    await other.release();
    expect(order).toEqual([]);

    j.onModuleInit();
    j.onModuleDestroy();
  });
});
