import { and, eq } from 'drizzle-orm';
import { Topics } from '@finfusion/events';
import type { Executor } from '../db/executor.js';
import {
  merchants,
  payments,
  plans,
  subscriptionActivity,
  subscriptionCycles,
  subscriptionSettings,
  subscriptions,
} from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { loadMerchantEnv } from '../config/env.js';
import { recordMerchantEvent } from '../acquiring/events.js';
import { major } from '../acquiring/common.js';
import { enqueueEvent } from '../events/outbox.js';
import { boundary, DEFAULT_RETRY_DAYS, grossFor, nextRetryAt, type BillingClock } from './billing.js';
import type { CycleRow, PlanRow, SubscriptionRow } from './views.js';

type PaymentRow = typeof payments.$inferSelect;

/**
 * What a subscription's payments do to it — called by the acquiring engine
 * **inside the payment's own transaction**, exactly as an invoice is paid
 * (`invoicing/apply-payment.ts`): a period is paid exactly when its money moved,
 * and a failed charge schedules its retry in the same commit that records it.
 *
 * Two ways in:
 *
 * - **A charge on the saved method** (the billing job, a plan change, a retry):
 *   the payment row carries `subscription_cycle_id`, the bill it was for.
 * - **A checkout the customer completed** (`source = 'subscription'`): the first
 *   period of a subscription without a trial, or paying what a past-due one
 *   owes. The method they paid with is saved and becomes the subscription's.
 *
 * ## Money that arrives late still counts
 *
 * The payment has moved money by the time this runs, so it is never refused.
 * A payment for a bill that was already closed — paid another way, written
 * off, or the subscription cancelled while it was in flight — becomes the
 * customer's credit against the next period (or, on an ended subscription, an
 * entry on the timeline for the business to refund).
 */

export interface PaidInput {
  payment: PaymentRow;
  /** The checkout session it came through, when it did. */
  session: { source: string; sourceRef: string | null } | null;
  /** A method saved by this payment, in this transaction. */
  mandateId: string | null;
  merchant: MerchantRow;
  scale: number;
  now: Date;
  clock: BillingClock;
}

export async function applySubscriptionPayment(tx: Executor, input: PaidInput): Promise<void> {
  const { payment: p, now } = input;
  const subId = p.subscriptionId ?? (input.session?.source === 'subscription' ? input.session.sourceRef : null);
  if (!subId) return;

  const [sub] = await tx
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.id, subId), eq(subscriptions.merchantId, p.merchantId), eq(subscriptions.mode, p.mode)))
    .for('update');
  if (!sub) return;
  const [plan] = await tx.select().from(plans).where(eq(plans.id, sub.planId));
  if (!p.subscriptionId) await tx.update(payments).set({ subscriptionId: sub.id }).where(eq(payments.id, p.id));

  // Which bill this pays.
  let cycle: CycleRow | undefined;
  if (p.subscriptionCycleId) {
    [cycle] = await tx.select().from(subscriptionCycles).where(eq(subscriptionCycles.id, p.subscriptionCycleId)).for('update');
  } else {
    [cycle] = await tx
      .select()
      .from(subscriptionCycles)
      .where(and(eq(subscriptionCycles.subscriptionId, sub.id), eq(subscriptionCycles.status, 'open')))
      .for('update');
    if (!cycle && sub.status === 'incomplete') {
      cycle = await openFirstCycle(tx, sub, plan, p, now, input.clock);
    }
  }
  const amount = BigInt(p.amountMinor);

  if (!cycle || cycle.status !== 'open') {
    // A bill that is already closed, or none at all: the money is the customer's credit.
    const ended = sub.status === 'canceled' || sub.status === 'incomplete_expired';
    if (!ended) {
      await tx
        .update(subscriptions)
        .set({ balanceMinor: (BigInt(sub.balanceMinor) + amount).toString(), updatedAt: now })
        .where(eq(subscriptions.id, sub.id));
    }
    await activity(tx, sub.id, ended ? 'payment_after_end' : 'payment_credited', 'customer', {
      paymentId: p.id,
      amount: major(amount, input.scale),
    });
    return;
  }

  await tx
    .update(subscriptionCycles)
    .set({ status: 'paid', paymentId: p.id, lastPaymentId: p.id, paidAt: now, closedAt: now, nextRetryAt: null })
    .where(eq(subscriptionCycles.id, cycle.id));

  const ended = sub.status === 'canceled' || sub.status === 'incomplete_expired';
  if (ended) {
    await activity(tx, sub.id, 'payment_after_end', 'customer', { paymentId: p.id, amount: major(amount, input.scale), cycleId: cycle.id });
    return;
  }

  const wasStatus = sub.status;
  const set: Partial<typeof subscriptions.$inferInsert> = {
    status: 'active',
    pastDueSince: null,
    userId: sub.userId ?? p.userId,
    mandateId: input.mandateId ?? sub.mandateId,
    startedAt: sub.startedAt ?? now,
    updatedAt: now,
  };
  let changedPlan: PlanRow | null = null;
  if (cycle.kind === 'cycle') {
    Object.assign(set, {
      currentPeriodStart: cycle.periodStart,
      currentPeriodEnd: cycle.periodEnd,
      billingAnchor: sub.billingAnchor ?? cycle.periodStart,
      cyclesPaid: Math.max(sub.cyclesPaid, cycle.number ?? 0),
      nextBillingAt: cycle.periodEnd,
    });
  } else {
    // A prorated plan change, charged: the switch happens now that it is paid.
    [changedPlan] = await tx.select().from(plans).where(eq(plans.id, cycle.planId));
    Object.assign(set, {
      planId: cycle.planId,
      quantity: cycle.quantity,
      balanceMinor: '0',
      pendingPlanId: null,
      pendingQuantity: null,
      ...(cycle.resetsPeriod
        ? {
            currentPeriodStart: cycle.periodStart,
            currentPeriodEnd: cycle.periodEnd,
            billingAnchor: cycle.periodStart,
            cyclesPaid: sub.cyclesPaid + 1,
            nextBillingAt: cycle.periodEnd,
          }
        : { nextBillingAt: sub.currentPeriodEnd ?? sub.nextBillingAt }),
    });
  }
  const [after] = await tx.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id)).returning();
  const nowPlan = changedPlan ?? plan;

  const charged = {
    paymentId: p.id,
    cycleId: cycle.id,
    kind: cycle.kind,
    amount: major(amount, input.scale)!,
    periodStart: cycle.periodStart.toISOString(),
    periodEnd: cycle.periodEnd.toISOString(),
  };
  await activity(tx, sub.id, cycle.kind === 'proration' ? 'plan_changed' : wasStatus === 'past_due' ? 'recovered' : 'charged', 'system', {
    ...charged,
    ...(cycle.kind === 'proration' ? { planId: cycle.planId, quantity: cycle.quantity, prorated: true } : { cycle: cycle.number }),
    ...(cycle.attempts > 0 ? { afterFailures: cycle.attempts } : {}),
  });
  if (input.mandateId) await activity(tx, sub.id, 'payment_method_updated', 'customer', { mandateId: input.mandateId });

  const data = { ...subscriptionEventData(after, nowPlan, input.scale), payment: charged };
  if (wasStatus === 'incomplete') {
    await recordMerchantEvent(tx, { merchantId: sub.merchantId, mode: sub.mode, type: 'subscription.activated', objectId: sub.id, data });
  }
  await recordMerchantEvent(tx, { merchantId: sub.merchantId, mode: sub.mode, type: 'subscription.charged', objectId: sub.id, data });
  if (wasStatus !== 'incomplete' && (wasStatus !== after.status || cycle.kind === 'proration')) {
    await recordMerchantEvent(tx, { merchantId: sub.merchantId, mode: sub.mode, type: 'subscription.updated', objectId: sub.id, data });
  }

  if (sub.mode === 'live') {
    await enqueueEvent(
      tx,
      Topics.subscription.charged,
      p.id,
      {
        subscriptionId: sub.id,
        merchantId: sub.merchantId,
        merchantName: input.merchant.displayName,
        ownerUserId: input.merchant.ownerUserId,
        customerUserId: (after.userId ?? p.userId)!,
        planId: nowPlan.id,
        planName: nowPlan.name,
        paymentId: p.id,
        asset: nowPlan.asset,
        amount: major(amount, input.scale)!,
        cycle: Math.max(after.cyclesPaid, 1),
        periodStart: (cycle.kind === 'cycle' || cycle.resetsPeriod ? cycle.periodStart : after.currentPeriodStart!).toISOString(),
        periodEnd: (cycle.kind === 'cycle' || cycle.resetsPeriod ? cycle.periodEnd : after.currentPeriodEnd!).toISOString(),
        prorated: cycle.kind === 'proration',
        periodEndsOn: day(cycle.kind === 'cycle' || cycle.resetsPeriod ? cycle.periodEnd : after.currentPeriodEnd!),
        manageUrl: manageUrl(after.publicToken),
      },
      after.userId ?? p.userId ?? undefined,
    );
  }
}

/** The first period of a subscription paid at a checkout: it starts now. */
async function openFirstCycle(tx: Executor, sub: SubscriptionRow, plan: PlanRow, p: PaymentRow, now: Date, clock: BillingClock): Promise<CycleRow> {
  const amount = BigInt(p.amountMinor);
  const [cycle] = await tx
    .insert(subscriptionCycles)
    .values({
      subscriptionId: sub.id,
      merchantId: sub.merchantId,
      mode: sub.mode,
      kind: 'cycle',
      number: 1,
      planId: plan.id,
      quantity: sub.quantity,
      asset: plan.asset,
      periodStart: now,
      periodEnd: boundary(now, plan, 1, clock),
      amountMinor: amount.toString(),
      balanceAppliedMinor: '0',
      dueMinor: amount.toString(),
      lastPaymentId: p.id,
    })
    .returning();
  return cycle;
}

export interface FailedInput {
  payment: PaymentRow;
  now: Date;
  clock: BillingClock;
  scaleOf: (asset: string) => Promise<number>;
}

/** A charge on the saved method failed: the bill it was for takes the failure. */
export async function applySubscriptionFailure(tx: Executor, input: FailedInput): Promise<void> {
  const p = input.payment;
  if (!p.subscriptionCycleId) return;
  const [cycle] = await tx.select().from(subscriptionCycles).where(eq(subscriptionCycles.id, p.subscriptionCycleId)).for('update');
  if (!cycle || cycle.status !== 'open') return;
  await recordCycleFailure(tx, {
    cycle,
    paymentId: p.id,
    code: p.failureCode ?? 'failed',
    message: p.failureMessage ?? 'The payment failed.',
    now: input.now,
    clock: input.clock,
    scale: await input.scaleOf(cycle.asset),
  });
}

export interface CycleFailure {
  cycle: CycleRow;
  /** Null when the charge was refused before any payment existed — a revoked mandate, say. */
  paymentId: string | null;
  code: string;
  message: string;
  now: Date;
  clock: BillingClock;
  scale: number;
}

/**
 * One failed attempt at a bill, and what follows from it.
 *
 * - **A prorated plan change** is not chased: the change simply does not
 *   happen, and whoever asked for it was told at once.
 * - **The first period of a subscription not yet started** is not chased
 *   either: the subscription stays `incomplete` until the customer starts it
 *   with a method that works, or it lapses.
 * - **A renewal** goes `past_due` and is retried on the business's schedule —
 *   or, after the last retry, the subscription ends (`dunning`).
 */
export async function recordCycleFailure(tx: Executor, f: CycleFailure): Promise<void> {
  const { cycle, now } = f;
  const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.id, cycle.subscriptionId)).for('update');
  if (!sub) return;
  const attempts = cycle.attempts + 1;
  const firstFailedAt = cycle.firstFailedAt ?? now;
  const failure = { lastFailureCode: f.code.slice(0, 60), lastFailureMessage: f.message.slice(0, 300), lastPaymentId: f.paymentId ?? cycle.lastPaymentId };
  const [plan] = await tx.select().from(plans).where(eq(plans.id, sub.planId));
  const due = major(cycle.dueMinor, f.scale)!;
  const failedData = (extra: Record<string, unknown>) => ({
    ...subscriptionEventData(sub, plan, f.scale),
    failure: { cycleId: cycle.id, kind: cycle.kind, paymentId: f.paymentId, code: f.code, message: f.message, attempt: attempts, amount: due, ...extra },
  });

  const ended = sub.status === 'canceled' || sub.status === 'incomplete_expired';
  if (cycle.kind === 'proration' || sub.status === 'incomplete' || ended) {
    await tx
      .update(subscriptionCycles)
      .set({ ...failure, status: ended ? 'void' : 'failed', attempts, firstFailedAt, nextRetryAt: null, closedAt: now })
      .where(eq(subscriptionCycles.id, cycle.id));
    await activity(tx, sub.id, cycle.kind === 'proration' ? 'plan_change_failed' : 'first_payment_failed', 'system', {
      paymentId: f.paymentId,
      code: f.code,
      amount: due,
    });
    await recordMerchantEvent(tx, {
      merchantId: sub.merchantId,
      mode: sub.mode,
      type: 'subscription.payment_failed',
      objectId: sub.id,
      data: failedData({ nextRetryAt: null, canceled: false }),
    });
    return;
  }

  const [settings] = await tx.select().from(subscriptionSettings).where(eq(subscriptionSettings.merchantId, sub.merchantId));
  const retryDays = settings?.retryDays?.length ? settings.retryDays : [...DEFAULT_RETRY_DAYS];
  const next = nextRetryAt(firstFailedAt, attempts, retryDays, f.clock.dayMs);
  const [merchant] = await tx.select().from(merchants).where(eq(merchants.id, sub.merchantId));

  if (next) {
    await tx
      .update(subscriptionCycles)
      .set({ ...failure, attempts, firstFailedAt, nextRetryAt: next })
      .where(eq(subscriptionCycles.id, cycle.id));
    const [after] = await tx
      .update(subscriptions)
      .set({ status: 'past_due', pastDueSince: sub.pastDueSince ?? now, nextBillingAt: next, updatedAt: now })
      .where(eq(subscriptions.id, sub.id))
      .returning();
    await activity(tx, sub.id, 'payment_failed', 'system', { paymentId: f.paymentId, code: f.code, attempt: attempts, nextRetryAt: next.toISOString(), amount: due });
    await recordMerchantEvent(tx, {
      merchantId: sub.merchantId,
      mode: sub.mode,
      type: 'subscription.payment_failed',
      objectId: sub.id,
      data: failedData({ nextRetryAt: next.toISOString(), canceled: false }),
    });
    if (sub.status !== 'past_due') {
      await recordMerchantEvent(tx, {
        merchantId: sub.merchantId,
        mode: sub.mode,
        type: 'subscription.updated',
        objectId: sub.id,
        data: subscriptionEventData(after, plan, f.scale),
      });
    }
    if (sub.mode === 'live' && merchant) await announceFailure(tx, sub, plan, merchant, cycle, f, attempts, next, false);
    return;
  }

  // The schedule is used up: the bill is written off and the subscription ends.
  await tx
    .update(subscriptionCycles)
    .set({ ...failure, status: 'uncollectible', attempts, firstFailedAt, nextRetryAt: null, closedAt: now })
    .where(eq(subscriptionCycles.id, cycle.id));
  const [after] = await tx
    .update(subscriptions)
    .set({
      status: 'canceled',
      endedAt: now,
      endedReason: 'dunning',
      canceledAt: sub.canceledAt ?? now,
      pastDueSince: null,
      nextBillingAt: null,
      pendingPlanId: null,
      pendingQuantity: null,
      updatedAt: now,
    })
    .where(eq(subscriptions.id, sub.id))
    .returning();
  await activity(tx, sub.id, 'payment_failed', 'system', { paymentId: f.paymentId, code: f.code, attempt: attempts, nextRetryAt: null, amount: due });
  await activity(tx, sub.id, 'canceled', 'system', { reason: 'dunning', attempts });
  await recordMerchantEvent(tx, {
    merchantId: sub.merchantId,
    mode: sub.mode,
    type: 'subscription.payment_failed',
    objectId: sub.id,
    data: failedData({ nextRetryAt: null, canceled: true }),
  });
  await recordMerchantEvent(tx, {
    merchantId: sub.merchantId,
    mode: sub.mode,
    type: 'subscription.canceled',
    objectId: sub.id,
    data: { ...subscriptionEventData(after, plan, f.scale), reason: 'dunning' },
  });
  if (sub.mode === 'live' && merchant) await announceFailure(tx, sub, plan, merchant, cycle, f, attempts, null, true);
}

async function announceFailure(
  tx: Executor,
  sub: SubscriptionRow,
  plan: PlanRow,
  merchant: MerchantRow,
  cycle: CycleRow,
  f: CycleFailure,
  attempt: number,
  next: Date | null,
  canceled: boolean,
): Promise<void> {
  if (!sub.userId) return;
  await enqueueEvent(
    tx,
    Topics.subscription.paymentFailed,
    `${cycle.id}:${attempt}`,
    {
      subscriptionId: sub.id,
      merchantId: sub.merchantId,
      merchantName: merchant.displayName,
      ownerUserId: merchant.ownerUserId,
      customerUserId: sub.userId,
      planName: plan.name,
      asset: cycle.asset,
      amount: major(cycle.dueMinor, f.scale)!,
      attempt,
      reason: f.message,
      // The stable code beside the service's words, so the notification can
      // say why in the customer's language (P6.11) and fall back to `reason`.
      reasonCode: f.code,
      nextRetryAt: next?.toISOString() ?? null,
      canceled,
      retryOn: next ? day(next) : null,
      manageUrl: manageUrl(sub.publicToken),
    },
    sub.userId,
  );
}

/** The compact subscription object every event carries. */
export function subscriptionEventData(s: SubscriptionRow, plan: PlanRow, scale: number) {
  return {
    id: s.id,
    status: s.status,
    customerId: s.customerId,
    planId: plan.id,
    planName: plan.name,
    quantity: s.quantity,
    asset: plan.asset,
    amount: major(grossFor(BigInt(plan.amountMinor), s.quantity), scale),
    currentPeriodStart: s.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
    trialEnd: s.trialEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    mandateId: s.mandateId,
    url: manageUrl(s.publicToken),
  };
}

export async function activity(
  tx: Executor,
  subscriptionId: string,
  type: string,
  actorKind: 'user' | 'api_key' | 'customer' | 'system',
  detail: Record<string, unknown>,
  actorId: string | null = null,
): Promise<void> {
  await tx.insert(subscriptionActivity).values({ subscriptionId, type, detail, actorKind, actorId });
}

export function manageUrl(token: string): string {
  return `${loadMerchantEnv().WEB_URL.replace(/\/$/, '')}/subscribe/${token}`;
}

/** A date as a person reads it in a message: "5 Oct 2026". */
export function day(d: Date): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(d);
}
