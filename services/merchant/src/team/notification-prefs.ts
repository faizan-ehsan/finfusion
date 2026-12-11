import { Topics } from '@finfusion/events';
import type { MemberRole } from '../db/schema.js';
import { can, type Permission } from '../access/rbac.js';

/**
 * The merchant alerts a team member can switch on or off (portal #34), and who
 * gets each one by default.
 *
 * ## Two gates, in this order
 *
 * 1. **Permission.** An alert is offered only to roles that could see the thing
 *    it is about: a cashier cannot view settlements, so "settlement completed"
 *    is not theirs to opt into. A preference cannot widen what a role sees.
 * 2. **Preference.** Within that, each person chooses. Only overrides are
 *    stored (`notification_prefs`); the default is `defaultFor`, so adding an
 *    alert here needs no backfill and every existing member gets the sensible
 *    default the moment it ships.
 */
export interface MerchantAlert {
  key: string;
  label: string;
  /** The bus topics this alert covers. */
  topics: readonly string[];
  requires: Permission;
  defaultFor: readonly MemberRole[];
}

export const MERCHANT_ALERTS: readonly MerchantAlert[] = [
  {
    key: 'payment.succeeded',
    label: 'A payment is received',
    topics: [Topics.merchant.paymentSucceeded],
    requires: 'payments:read',
    defaultFor: ['owner', 'finance'],
  },
  {
    key: 'payment.refunded',
    label: 'A refund is issued',
    topics: [Topics.merchant.paymentRefunded],
    requires: 'payments:read',
    defaultFor: ['owner', 'finance', 'support'],
  },
  {
    key: 'dispute.opened',
    label: 'A customer opens a dispute',
    topics: [Topics.dispute.opened],
    requires: 'disputes:read',
    defaultFor: ['owner', 'admin', 'finance', 'support'],
  },
  {
    key: 'dispute.updated',
    label: 'A dispute needs a reply or changes state',
    topics: [Topics.dispute.updated],
    requires: 'disputes:read',
    defaultFor: ['owner', 'finance', 'support'],
  },
  {
    key: 'dispute.resolved',
    label: 'A dispute is decided',
    topics: [Topics.dispute.resolved],
    requires: 'disputes:read',
    defaultFor: ['owner', 'admin', 'finance', 'support'],
  },
  {
    key: 'settlement.completed',
    label: 'Money settles to your balance',
    topics: [Topics.settlement.completed],
    requires: 'finance:read',
    defaultFor: ['owner', 'finance'],
  },
  {
    key: 'withdrawal.completed',
    label: 'A withdrawal reaches your wallet',
    topics: [Topics.merchant.withdrawalCompleted],
    requires: 'balance:withdraw',
    defaultFor: ['owner'],
  },
  {
    key: 'invoice.paid',
    label: 'An invoice is paid',
    topics: [Topics.invoice.paid],
    requires: 'invoices:read',
    defaultFor: ['owner', 'finance'],
  },
  {
    key: 'subscription.payment_failed',
    label: 'A subscription payment fails',
    topics: [Topics.subscription.paymentFailed],
    requires: 'subscriptions:read',
    defaultFor: ['owner', 'finance'],
  },
  {
    key: 'webhook.failed',
    label: 'A webhook gives up after its last retry',
    topics: [Topics.webhook.failed],
    requires: 'developers:manage',
    defaultFor: ['owner', 'admin', 'developer'],
  },
  {
    key: 'kyb.updated',
    label: 'Business verification is decided',
    topics: [Topics.merchant.onboarded, Topics.merchant.kybActionRequired],
    requires: 'kyb:manage',
    defaultFor: ['owner', 'admin'],
  },
];

export function alertForTopic(topic: string): MerchantAlert | undefined {
  return MERCHANT_ALERTS.find((a) => a.topics.includes(topic));
}

/** Whether a member with `role` gets `alert`, given their stored overrides. */
export function wants(role: MemberRole, alert: MerchantAlert, overrides: ReadonlyMap<string, boolean>): boolean {
  if (!can(role, alert.requires)) return false;
  return overrides.get(alert.key) ?? alert.defaultFor.includes(role);
}

/** The preference grid for one member: only the alerts their role may have. */
export function prefsFor(role: MemberRole, overrides: ReadonlyMap<string, boolean>) {
  return MERCHANT_ALERTS.filter((a) => can(role, a.requires)).map((a) => ({
    key: a.key,
    label: a.label,
    enabled: overrides.get(a.key) ?? a.defaultFor.includes(role),
    default: a.defaultFor.includes(role),
  }));
}
