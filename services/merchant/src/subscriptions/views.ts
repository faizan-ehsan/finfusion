import type { customers, plans, subscriptionActivity, subscriptionCycles, subscriptions } from '../db/schema.js';
import { major } from '../acquiring/common.js';
import { grossFor, renewalCharge } from './billing.js';

export type PlanRow = typeof plans.$inferSelect;
export type SubscriptionRow = typeof subscriptions.$inferSelect;
export type CycleRow = typeof subscriptionCycles.$inferSelect;
export type ActivityRow = typeof subscriptionActivity.$inferSelect;
type CustomerRow = typeof customers.$inferSelect;

/** The statuses in which a subscription is being billed. */
export const RUNNING = ['trialing', 'active', 'past_due'] as const;
export function isRunning(s: Pick<SubscriptionRow, 'status'>): boolean {
  return (RUNNING as readonly string[]).includes(s.status);
}

export function planView(p: PlanRow, scale: number, subscribers?: number) {
  return {
    id: p.id,
    object: 'plan' as const,
    mode: p.mode,
    name: p.name,
    description: p.description,
    asset: p.asset,
    amount: major(p.amountMinor, scale)!,
    interval: p.interval,
    intervalCount: p.intervalCount,
    trialDays: p.trialDays,
    proration: p.proration,
    active: p.active,
    metadata: p.metadata,
    /** Subscriptions being billed on this plan now — trialing, active or past due. */
    ...(subscribers === undefined ? {} : { subscribers }),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export interface SubscriptionContext {
  webUrl: string;
  minimumMinor: bigint;
  /** The open cycle, if one is being chased — for the next retry and what is owed. */
  openCycle?: CycleRow | null;
  /** The plan a scheduled change switches to, for the upcoming charge. */
  pendingPlan?: PlanRow | null;
}

/**
 * A subscription as the business and its integration see it. Everything a
 * support person is asked — "when will I be charged, how much, why did it
 * fail?" — is answerable from this one object.
 */
export function subscriptionView(s: SubscriptionRow, plan: PlanRow, customer: CustomerRow | null, scale: number, ctx: SubscriptionContext) {
  const gross = grossFor(BigInt(plan.amountMinor), s.quantity);
  const open = ctx.openCycle ?? null;
  return {
    id: s.id,
    object: 'subscription' as const,
    mode: s.mode,
    status: s.status,
    customerId: s.customerId,
    customer: customer ? { id: customer.id, name: customer.name, email: customer.email, finfusionAccount: customer.userId !== null } : null,
    plan: { id: plan.id, name: plan.name, interval: plan.interval, intervalCount: plan.intervalCount, amount: major(plan.amountMinor, scale)! },
    quantity: s.quantity,
    asset: plan.asset,
    /** One period's price: the plan's times the quantity. */
    amount: major(gross, scale)!,
    trialDays: s.trialDays,
    mandateId: s.mandateId,
    /** Positive: the customer's credit. Negative: owed, added to the next charge. */
    balance: major(s.balanceMinor, scale)!,
    currentPeriodStart: s.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: s.currentPeriodEnd?.toISOString() ?? null,
    trialStart: s.trialStart?.toISOString() ?? null,
    trialEnd: s.trialEnd?.toISOString() ?? null,
    cyclesPaid: s.cyclesPaid,
    cancelAtPeriodEnd: s.cancelAtPeriodEnd,
    cancelRequestedBy: s.cancelRequestedBy,
    cancelReason: s.cancelReason,
    canceledAt: s.canceledAt?.toISOString() ?? null,
    endedAt: s.endedAt?.toISOString() ?? null,
    endedReason: s.endedReason,
    pendingChange: s.pendingPlanId ? { planId: s.pendingPlanId, planName: ctx.pendingPlan?.name ?? null, quantity: s.pendingQuantity } : null,
    pastDueSince: s.pastDueSince?.toISOString() ?? null,
    upcoming: upcoming(s, plan, scale, ctx),
    dunning: open
      ? {
          cycleId: open.id,
          amountDue: major(open.dueMinor, scale)!,
          attempts: open.attempts,
          nextRetryAt: open.nextRetryAt?.toISOString() ?? null,
          lastFailure: open.lastFailureCode ? { code: open.lastFailureCode, message: open.lastFailureMessage } : null,
        }
      : null,
    url: `${ctx.webUrl.replace(/\/$/, '')}/subscribe/${s.publicToken}`,
    incompleteExpiresAt: s.status === 'incomplete' ? (s.incompleteExpiresAt?.toISOString() ?? null) : null,
    description: s.description,
    metadata: s.metadata,
    startedAt: s.startedAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
  };
}

/**
 * The next charge, if there is one: when, and how much after any credit —
 * what the customer is told before it happens. None for a subscription that
 * ends at the close of this period, or has ended.
 */
function upcoming(s: SubscriptionRow, plan: PlanRow, scale: number, ctx: SubscriptionContext) {
  if (s.cancelAtPeriodEnd) return null;
  if (s.status === 'past_due' && ctx.openCycle) {
    return ctx.openCycle.nextRetryAt ? { at: ctx.openCycle.nextRetryAt.toISOString(), amount: major(ctx.openCycle.dueMinor, scale)!, retry: true } : null;
  }
  const at = s.status === 'trialing' ? s.trialEnd : s.status === 'active' ? s.currentPeriodEnd : null;
  if (!at) return null;
  const nextPlan = s.pendingPlanId && ctx.pendingPlan ? ctx.pendingPlan : plan;
  const quantity = s.pendingQuantity ?? s.quantity;
  const charge = renewalCharge(grossFor(BigInt(nextPlan.amountMinor), quantity), BigInt(s.balanceMinor), ctx.minimumMinor);
  return { at: at.toISOString(), amount: major(charge.dueMinor, scale)!, retry: false };
}

export function cycleView(c: CycleRow, scale: number) {
  return {
    id: c.id,
    object: 'subscription_cycle' as const,
    kind: c.kind,
    number: c.number,
    planId: c.planId,
    quantity: c.quantity,
    periodStart: c.periodStart.toISOString(),
    periodEnd: c.periodEnd.toISOString(),
    amount: major(c.amountMinor, scale)!,
    /** Credit used (positive) or carried debt added (negative). */
    balanceApplied: major(c.balanceAppliedMinor, scale)!,
    amountDue: major(c.dueMinor, scale)!,
    status: c.status,
    attempts: c.attempts,
    nextRetryAt: c.nextRetryAt?.toISOString() ?? null,
    lastFailure: c.lastFailureCode ? { code: c.lastFailureCode, message: c.lastFailureMessage } : null,
    paymentId: c.paymentId,
    createdAt: c.createdAt.toISOString(),
    paidAt: c.paidAt?.toISOString() ?? null,
    closedAt: c.closedAt?.toISOString() ?? null,
  };
}

export function activityView(a: ActivityRow) {
  return {
    id: a.id,
    type: a.type,
    detail: a.detail,
    actor: { kind: a.actorKind, id: a.actorId },
    at: a.createdAt.toISOString(),
  };
}
