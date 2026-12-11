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
import { DB, type MerchantDb } from '../db/db.module.js';
import { merchantMembers, notificationPrefs, outbox } from '../db/schema.js';
import { loadMerchantEnv } from '../config/env.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { alertForTopic, wants } from '../team/notification-prefs.js';

const TICK_MS = 5_000;
const BATCH = 50;
export const MAX_ATTEMPTS = 8;
const RELAY_LOCK_KEY = 0x0606_0002;

/**
 * A template key, or a function choosing one from the payload. A named alias,
 * not an inline type: `template-keys.spec.ts` finds these tables with a regex
 * that an `=>` inside the annotation hides them from (card-issuing's relay has
 * the full story).
 */
type TemplateChoice = string | ((payload: Record<string, unknown>) => string);

/**
 * Three audiences, three tables, because the same event means different things
 * to different people and each needs its own words.
 *
 * **Team** — the merchant's staff, each filtered by what their role may see and
 * by their own alert preferences (`notification-prefs.ts`). A payment received
 * is news to the owner; a cashier who cannot view settlements never hears about
 * one, whatever they toggle.
 */
const MERCHANT_TEAM_TEMPLATES: Record<string, TemplateChoice> = {
  [Topics.merchant.onboarded]: 'merchant.onboarded',
  [Topics.merchant.kybActionRequired]: 'merchant.kyb_action_required',
  [Topics.merchant.paymentSucceeded]: 'merchant.payment_received',
  [Topics.merchant.paymentRefunded]: 'merchant.refund_issued',
  // To developers by default (`webhook.failed` alert): somebody has to fix the
  // endpoint and resend, and nothing else will tell them it stopped working.
  [Topics.webhook.failed]: 'merchant.webhook_failed',
  // Every payment against an invoice, to the people who chase invoices (the
  // `invoice.paid` alert: owner and finance by default).
  [Topics.invoice.paid]: (p) => (p.status === 'paid' ? 'merchant.invoice_paid' : 'merchant.invoice_partially_paid'),
  // A subscription payment failed (the `subscription.payment_failed` alert:
  // owner and finance by default) — and, on the last try, that it is lost.
  [Topics.subscription.paymentFailed]: (p) => (p.canceled === true ? 'merchant.subscription_lost' : 'merchant.subscription_payment_failed_team'),
  // P6.7: money became available (the `settlement.completed` alert: owner and
  // finance) — unless nothing did, a day whose payments were all refunded:
  // "0.00 added to your balance" is noise, and the run is in the portal anyway.
  [Topics.settlement.completed]: (p) => (isZero(p.net) ? NO_TEMPLATE : 'merchant.settlement_completed'),
  // A withdrawal reached the owner's wallet (the owner's alone, like the act).
  [Topics.merchant.withdrawalCompleted]: 'merchant.withdrawal_completed',
  // P6.8 — the dispute alerts. Opened: money is frozen and a clock is running.
  [Topics.dispute.opened]: (p) => (p.source === 'chargeback' ? 'merchant.chargeback_opened' : 'merchant.dispute_opened'),
  // Updated: news the team did not make itself. Their own replies and
  // submissions are not news to them.
  [Topics.dispute.updated]: (p) => (p.actor === 'merchant' ? NO_TEMPLATE : (DISPUTE_UPDATE_TEAM_TEMPLATES[disputeNews(p)] ?? NO_TEMPLATE)),
  [Topics.dispute.resolved]: (p) => DISPUTE_OUTCOME_TEAM_TEMPLATES[String(p.outcome)] ?? NO_TEMPLATE,
};

/**
 * What a `dispute.updated` is news of, for whoever did not make it: the
 * customer wrote, the dispute went for review (the business submitted, or the
 * deadline did it), or the reviewer wrote.
 */
function disputeNews(p: Record<string, unknown>): 'customer' | 'review' | 'reviewer' | 'business' {
  if (p.change === 'state' && p.state === 'review') return 'review';
  if (p.actor === 'customer') return 'customer';
  if (p.actor === 'platform') return 'reviewer';
  return 'business';
}

/*
 * The dispute choices as tables rather than nested ternaries, so every key is
 * a plain `key: 'template'` entry that `template-keys.spec.ts` can read.
 */
const DISPUTE_UPDATE_TEAM_TEMPLATES: Record<string, string> = {
  customer: 'merchant.dispute_customer_replied',
  review: 'merchant.dispute_under_review',
  reviewer: 'merchant.dispute_reviewer_message',
};

const DISPUTE_UPDATE_CUSTOMER_TEMPLATES: Record<string, string> = {
  business: 'merchant.dispute_business_replied',
  review: 'merchant.dispute_submitted_customer',
  reviewer: 'merchant.dispute_reviewer_message',
};

const DISPUTE_OUTCOME_TEAM_TEMPLATES: Record<string, string> = {
  won: 'merchant.dispute_won',
  lost: 'merchant.dispute_lost',
  withdrawn: 'merchant.dispute_withdrawn',
};

/** A major-unit decimal string that is zero ("0", "0.00"). */
function isZero(v: unknown): boolean {
  return typeof v === 'string' && /^0+(\.0+)?$/.test(v);
}

/**
 * **Customer** — the person who paid. Only for what happens while they are not
 * looking: a checkout payment needs no push (they are on the receipt screen),
 * but a subscription renewal, a refund or a dispute decision does.
 */
const CUSTOMER_TEMPLATES: Record<string, TemplateChoice> = {
  // Only a charge with no checkout behind it — a saved method charged while the
  // customer was elsewhere. `NO_TEMPLATE` for a checkout payment: they watched
  // it; and for a subscription charge, which `subscription.charged` tells them
  // about in its own words (the plan, the period) — once, not twice.
  [Topics.merchant.paymentSucceeded]: (p) => (p.checkoutSessionId || p.source === 'subscription' ? NO_TEMPLATE : 'merchant.charged_you'),
  [Topics.merchant.paymentRefunded]: 'merchant.refund_received',
  // A bill arriving, or a nudge about one — to a customer with a FinFusion account.
  [Topics.invoice.sent]: (p) => (p.reminder === true ? 'merchant.invoice_reminder' : 'merchant.invoice_sent'),
  // P6.6: a period charged, a charge that failed (and when it will be tried
  // again, or that the subscription is over), and the notice before a trial
  // turns into a charge — the one message that must arrive before money moves.
  [Topics.subscription.charged]: 'merchant.subscription_charged',
  [Topics.subscription.paymentFailed]: (p) => (p.canceled === true ? 'merchant.subscription_ended_unpaid' : 'merchant.subscription_payment_failed'),
  [Topics.subscription.trialEnding]: 'merchant.subscription_trial_ending',
  // P6.8. Not `dispute.opened`: the customer opened it themselves (they are on
  // the confirmation), or their card issuer did and told them (`card.chargeback`).
  // Updates the customer did not make: the business answered, or the reviewer wrote.
  [Topics.dispute.updated]: (p) => (p.actor === 'customer' ? NO_TEMPLATE : (DISPUTE_UPDATE_CUSTOMER_TEMPLATES[disputeNews(p)] ?? NO_TEMPLATE)),
  // The decision. A card customer hears from the card side, which moves their
  // money: `card.dispute_refunded` when the acquirer returns it,
  // `card.chargeback_reversed` when a chargeback is undone — and a chargeback
  // the business lost changes nothing for them. A withdrawal was their own act.
  [Topics.dispute.resolved]: (p) => DISPUTE_OUTCOME_CUSTOMER_TEMPLATES[customerOutcome(p)] ?? NO_TEMPLATE,
};

/** The decision as the customer needs to hear it from here, or `none` when the card side or their own act already told them. */
function customerOutcome(p: Record<string, unknown>): 'refunded' | 'declined' | 'none' {
  if (p.outcome === 'lost') return p.method === 'card' ? 'none' : 'refunded';
  if (p.outcome === 'won') return p.source === 'chargeback' ? 'none' : 'declined';
  return 'none';
}

const DISPUTE_OUTCOME_CUSTOMER_TEMPLATES: Record<string, string> = {
  refunded: 'merchant.dispute_refunded_customer',
  declined: 'merchant.dispute_declined_customer',
};

/**
 * **By email** — someone the business knows only by address. Sent only when
 * the event has no FinFusion user to tell (`unless`), so a customer with an
 * account is told in the app, once, and not twice through two channels.
 */
const EMAIL_TEMPLATES: Record<string, { key: TemplateChoice; email: string; unless: string }> = {
  [Topics.invoice.sent]: {
    key: (p) => (p.reminder === true ? 'merchant.invoice_reminder' : 'merchant.invoice_sent'),
    email: 'customerEmail',
    unless: 'customerUserId',
  },
};

/** Somebody to tell: a FinFusion user, or an email address with no account behind it. */
export type Recipient = { userId: string; template: string } | { email: string; template: string };

/** A choice function's way of saying "this audience hears nothing about this one". */
const NO_TEMPLATE = '';

/** **Addressed** — an event that names exactly one recipient field. */
const ADDRESSED_TEMPLATES: Record<string, { key: TemplateChoice; to: string }> = {
  [Topics.merchant.memberInvited]: { key: 'merchant.member_invited', to: 'inviteeUserId' },
};

/** Every topic somebody might be told about; anything else is published without a send. */
export const AUDIENCE_TOPICS: string[] = [
  ...new Set([
    ...Object.keys(MERCHANT_TEAM_TEMPLATES),
    ...Object.keys(CUSTOMER_TEMPLATES),
    ...Object.keys(ADDRESSED_TEMPLATES),
    ...Object.keys(EMAIL_TEMPLATES),
  ]),
];

/**
 * Drains the merchant outbox into the notification service: at-least-once, an
 * attempt counter, a dead-letter threshold, gauges for both — the platform's
 * relay shape (payments, cards).
 *
 * One event may notify several people. They are sent in turn and the row is
 * marked published only when all succeed, so a failure part-way re-sends to the
 * ones already told. That is the same at-least-once contract as everywhere else
 * — a duplicate notification is recoverable, a lost "your business is verified"
 * is not — and de-duplication belongs in the notification service, once.
 */
@Injectable()
export class MerchantOutboxRelay implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MerchantOutboxRelay.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, RELAY_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    @Optional() private readonly metrics?: MerchantMetrics,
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
      if (published || failed) this.logger.log(`merchant outbox: ${published} published, ${failed} failed`);
      await this.refreshGauges();
    } catch (e) {
      this.logger.warn(`merchant outbox tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  async drain(): Promise<{ published: number; failed: number }> {
    // A topic no table gives an audience — `webhook.delivered`, one per
    // successful webhook — has nobody to tell. Delivering it row by row would
    // do nothing fifty times a tick and queue every payment notification behind
    // it, so it is marked published in one statement first. Same outcome as the
    // loop below with zero recipients, minus the queue.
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
        await this.handle.db
          .update(outbox)
          .set({ publishedAt: new Date(), lastError: null })
          .where(eq(outbox.id, row.id));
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

  /** Who hears about this event, and in which words — a user in the app, or an address by email. */
  async recipients(topic: string, payload: Record<string, unknown>): Promise<Recipient[]> {
    const out: Recipient[] = [];
    const pick = (c: TemplateChoice) => (typeof c === 'function' ? c(payload) : c);

    const team = MERCHANT_TEAM_TEMPLATES[topic];
    const teamTemplate = team ? pick(team) : NO_TEMPLATE;
    if (teamTemplate !== NO_TEMPLATE && typeof payload.merchantId === 'string') {
      for (const userId of await this.teamFor(payload.merchantId, topic)) out.push({ userId, template: teamTemplate });
    }

    const customer = CUSTOMER_TEMPLATES[topic];
    const customerTemplate = customer ? pick(customer) : NO_TEMPLATE;
    if (customerTemplate !== NO_TEMPLATE && typeof payload.customerUserId === 'string') {
      out.push({ userId: payload.customerUserId, template: customerTemplate });
    }

    const addressed = ADDRESSED_TEMPLATES[topic];
    const to = addressed ? payload[addressed.to] : undefined;
    if (addressed && typeof to === 'string') out.push({ userId: to, template: pick(addressed.key) });

    const byEmail = EMAIL_TEMPLATES[topic];
    const address = byEmail ? payload[byEmail.email] : undefined;
    if (byEmail && typeof address === 'string' && address && !payload[byEmail.unless]) {
      out.push({ email: address, template: pick(byEmail.key) });
    }

    return out;
  }

  /** Team members whose role may see this alert and who have not switched it off. */
  private async teamFor(merchantId: string, topic: string): Promise<string[]> {
    const alert = alertForTopic(topic);
    if (!alert) return [];
    const rows = await this.handle.db
      .select({ userId: merchantMembers.userId, role: merchantMembers.role, enabled: notificationPrefs.enabled })
      .from(merchantMembers)
      .leftJoin(
        notificationPrefs,
        and(
          eq(notificationPrefs.merchantId, merchantMembers.merchantId),
          eq(notificationPrefs.userId, merchantMembers.userId),
          eq(notificationPrefs.eventKey, alert.key),
        ),
      )
      .where(eq(merchantMembers.merchantId, merchantId));
    return rows
      .filter((r) => wants(r.role, alert, new Map(r.enabled === null ? [] : [[alert.key, r.enabled]])))
      .map((r) => r.userId);
  }

  private async deliver(topic: string, envelope: EventEnvelope): Promise<void> {
    const payload = envelope.payload as Record<string, unknown>;
    for (const r of await this.recipients(topic, payload)) {
      // `POST /notifications/send` with the internal key and `vars` — the
      // contract the money relay has used since M02, and the one card-issuing
      // learned by getting it wrong three ways at once. An address with no
      // account behind it goes to `send-email`, which renders the same template.
      const path = 'userId' in r ? 'send' : 'send-email';
      const body = 'userId' in r ? { userId: r.userId, templateKey: r.template } : { email: r.email, templateKey: r.template };
      const res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
        body: JSON.stringify({ ...body, vars: stringVars(payload) }),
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
      FROM merchant.outbox
    `)) as unknown as Array<{ pending: string; dead: string }>;
    this.metrics.outboxPending.set(Number(row?.pending ?? 0));
    this.metrics.outboxDeadLettered.set(Number(row?.dead ?? 0));
  }
}

/**
 * Template variables as strings. The templates interpolate `{{name}}` and a
 * boolean renders as the word "true" — so booleans and numbers are rendered
 * here, once, and a role is spelled the way a person would say it.
 */
export function stringVars(payload: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') out[k] = k === 'role' ? v.replace('_', ' ') : v;
    else if (typeof v === 'number' || typeof v === 'bigint') out[k] = String(v);
    else if (typeof v === 'boolean') out[k] = v ? 'yes' : 'no';
  }
  return out;
}
