import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { Topics, type EventEnvelope } from '@finfusion/events';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type EngagementDb } from '../db/db.module.js';
import { outbox } from '../db/schema.js';
import { loadEngagementEnv } from '../config/env.js';
import { EngagementMetrics } from '../metrics/engagement.metrics.js';

const TICK_MS = 2_000;
const BATCH = 50;
export const MAX_ATTEMPTS = 8;
const RELAY_LOCK_KEY = 0x0707_0001;

/**
 * A template key, or a function choosing one from the payload. A named alias,
 * not an inline type: `template-keys.spec.ts` finds these tables with a regex
 * that an `=>` inside the annotation hides them from.
 */
type TemplateChoice = string | ((payload: Record<string, unknown>) => string);

/** A choice function's way of saying "nobody hears about this one". */
const NO_TEMPLATE = '';

/**
 * Who is told about each event, and in which words. Every M07 event names
 * exactly the person it is for, so one table does: the payload field holding
 * their user id, and the template.
 */
const ADDRESSED_TEMPLATES: Record<string, Array<{ to: string; key: TemplateChoice }>> = {
  [Topics.agent.statusChanged]: [{ to: 'ownerUserId', key: (p) => AGENT_STATUS_TEMPLATES[String(p.change)] ?? NO_TEMPLATE }],
  [Topics.agent.floatTransferred]: [
    { to: 'subAgentOwnerUserId', key: (p) => (p.direction === 'recall' ? 'agent.float_recalled' : 'agent.float_received') },
  ],
  // The customer is told; the agent is at the counter, looking at the receipt.
  [Topics.agent.cashInCompleted]: [{ to: 'customerUserId', key: 'agent.cashin_received' }],
  [Topics.agent.cashOutCompleted]: [{ to: 'customerUserId', key: 'agent.cashout_paid' }],
  [Topics.agent.settled]: [{ to: 'ownerUserId', key: 'agent.settled' }],
  [Topics.cashback.granted]: [{ to: 'userId', key: 'cashback.granted' }],
  [Topics.referral.completed]: [
    { to: 'inviterUserId', key: 'referral.inviter_rewarded' },
    { to: 'inviteeUserId', key: 'referral.invitee_rewarded' },
  ],
  [Topics.loan.disbursed]: [{ to: 'userId', key: 'loan.disbursed' }],
  [Topics.loan.repaid]: [{ to: 'userId', key: (p) => (p.fullyRepaid === true ? LOAN_TEMPLATES.closed : LOAN_TEMPLATES.repaid) }],
  [Topics.loan.defaulted]: [{ to: 'userId', key: 'loan.defaulted' }],
};

/** As a table, so `template-keys.spec.ts` reads every key. */
const LOAN_TEMPLATES: Record<string, string> = {
  repaid: 'loan.repaid',
  closed: 'loan.closed',
};

/*
 * The status choices as a table rather than nested ternaries, so every key is a
 * plain `key: 'template'` entry that `template-keys.spec.ts` can read.
 */
const AGENT_STATUS_TEMPLATES: Record<string, string> = {
  invited: 'agent.invited',
  approved: 'agent.approved',
  rejected: 'agent.rejected',
  suspended: 'agent.suspended',
  reinstated: 'agent.reinstated',
};

/** Every topic somebody might be told about; anything else is published without a send. */
export const AUDIENCE_TOPICS: string[] = Object.keys(ADDRESSED_TEMPLATES);

export interface Recipient {
  userId: string;
  template: string;
}

/**
 * Drains the engagement outbox into the notification service — at-least-once,
 * an attempt counter, a dead-letter threshold, gauges for both: the platform's
 * relay shape (payments, cards, merchant).
 *
 * A two-second tick rather than five: the customer standing at the counter is
 * told their cash arrived while the agent is still handing over the receipt.
 * The one-time code itself never travels this way — it would sit in the outbox
 * in plain text — and is sent directly (`clients/notify.client.ts`).
 */
@Injectable()
export class EngagementOutboxRelay implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EngagementOutboxRelay.name);
  private readonly env = loadEngagementEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, RELAY_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    @Optional() private readonly metrics?: EngagementMetrics,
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
      holdsLock = await this.lock.tryAcquire();
      if (!holdsLock) return;
      const { published, failed } = await this.drain();
      if (published || failed) this.logger.log(`engagement outbox: ${published} published, ${failed} failed`);
      await this.refreshGauges();
    } catch (e) {
      this.logger.warn(`engagement outbox tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  async drain(): Promise<{ published: number; failed: number }> {
    // Topics with nobody to tell are marked published in one statement, so they
    // never queue a notification behind them.
    await this.handle.db
      .update(outbox)
      .set({ publishedAt: new Date() })
      .where(and(isNull(outbox.publishedAt), notInArray(outbox.topic, AUDIENCE_TOPICS)));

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
        await this.handle.db.update(outbox).set({ publishedAt: new Date(), lastError: null }).where(eq(outbox.id, row.id));
        published++;
        this.metrics?.outboxDelivered.inc({ topic: row.topic });
      } catch (e) {
        await this.handle.db
          .update(outbox)
          .set({ attempts: row.attempts + 1, lastError: (e as Error).message.slice(0, 300) })
          .where(eq(outbox.id, row.id));
        failed++;
        this.metrics?.outboxFailures.inc({ topic: row.topic });
      }
    }
    return { published, failed };
  }

  /** Who hears about this event, and in which words. */
  recipients(topic: string, payload: Record<string, unknown>): Recipient[] {
    const out: Recipient[] = [];
    for (const route of ADDRESSED_TEMPLATES[topic] ?? []) {
      const to = payload[route.to];
      const template = typeof route.key === 'function' ? route.key(payload) : route.key;
      if (typeof to === 'string' && to && template !== NO_TEMPLATE) out.push({ userId: to, template });
    }
    return out;
  }

  private async deliver(topic: string, envelope: EventEnvelope): Promise<void> {
    const payload = envelope.payload as Record<string, unknown>;
    for (const r of this.recipients(topic, payload)) {
      const res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
        body: JSON.stringify({ userId: r.userId, templateKey: r.template, vars: stringVars(payload) }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`notification service responded ${res.status}: ${await res.text()}`);
    }
  }

  private async refreshGauges(): Promise<void> {
    if (!this.metrics) return;
    const [row] = (await this.handle.db.execute(sql`
      SELECT
        count(*) FILTER (WHERE published_at IS NULL AND attempts < ${MAX_ATTEMPTS}) AS pending,
        count(*) FILTER (WHERE published_at IS NULL AND attempts >= ${MAX_ATTEMPTS}) AS dead
      FROM engagement.outbox
    `)) as unknown as Array<{ pending: string; dead: string }>;
    this.metrics.outboxPending.set(Number(row?.pending ?? 0));
    this.metrics.outboxDeadLettered.set(Number(row?.dead ?? 0));
  }
}

/**
 * Template variables as strings: the templates interpolate `{{name}}`, so
 * booleans and numbers are rendered once, here, and a kind reads as a person
 * would say it ("super agent").
 */
export function stringVars(payload: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') out[k] = k === 'kind' ? v.replace('_', ' ') : v;
    else if (typeof v === 'number' || typeof v === 'bigint') out[k] = String(v);
    else if (typeof v === 'boolean') out[k] = v ? 'yes' : 'no';
  }
  return out;
}
