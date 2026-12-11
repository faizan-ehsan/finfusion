import type { MemberRole } from '../db/schema.js';

/**
 * What each merchant team role may do — the whole of the portal's RBAC
 * ("RBAC for merchant team roles", screens doc) in one table.
 *
 * ## Why permissions, not roles, at the call sites
 *
 * Every route asks for a *permission* (`payments:refund`), never a role. A route
 * that checks `role === 'admin' || role === 'finance'` has to be found and
 * edited when a role changes; a route that asks for `payments:refund` does not.
 * The table below is then the single place a role's reach is decided, and the
 * portal's role matrix (`GET /merchants/roles`) renders this table rather than a
 * copy of it.
 *
 * ## The two rules that are not in the table
 *
 * - **Only the owner withdraws.** A withdrawal (S29) moves settled money into
 *   the owner's personal wallet. An admin who could trigger it would be moving
 *   someone else's money into that person's account on their behalf — harmless
 *   in intent, and exactly the shape of a dispute nobody wants to arbitrate.
 * - **Only the owner makes or unmakes an admin.** An admin can manage the rest
 *   of the team, but two admins must not be able to remove each other in a race,
 *   and nobody but the owner can remove an admin the owner appointed.
 */
export const PERMISSIONS = [
  'merchant:read',
  'settings:write',
  'kyb:manage',
  'team:manage',
  'audit:read',
  'payments:read',
  'payments:refund',
  'orders:write',
  'customers:read',
  'customers:write',
  'checkout:manage',
  'pos:operate',
  'invoices:read',
  'invoices:write',
  'subscriptions:read',
  'subscriptions:write',
  'finance:read',
  'balance:withdraw',
  'disputes:read',
  'disputes:respond',
  'developers:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const READ_ALL: Permission[] = [
  'merchant:read',
  'payments:read',
  'customers:read',
  'invoices:read',
  'subscriptions:read',
  'finance:read',
  'disputes:read',
  'audit:read',
];

export const ROLE_PERMISSIONS: Record<MemberRole, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: PERMISSIONS.filter((p) => p !== 'balance:withdraw'),
  developer: [
    'merchant:read',
    'payments:read',
    'customers:read',
    'invoices:read',
    'subscriptions:read',
    'disputes:read',
    'checkout:manage',
    'developers:manage',
  ],
  finance: [
    ...READ_ALL,
    'payments:refund',
    'invoices:write',
    'subscriptions:write',
    'disputes:respond',
  ],
  support: [
    'merchant:read',
    'payments:read',
    'payments:refund',
    'orders:write',
    'customers:read',
    'customers:write',
    'pos:operate',
    'invoices:read',
    'subscriptions:read',
    'disputes:read',
    'disputes:respond',
  ],
  // In-store staff: take payments at the counter and look them up. Nothing
  // else — a cashier who can refund is a cashier who can pay themselves.
  cashier: ['merchant:read', 'pos:operate', 'payments:read'],
  viewer: READ_ALL,
};

/** Plain-language descriptions for the portal's role picker. */
export const ROLE_DESCRIPTIONS: Record<MemberRole, string> = {
  owner: 'Everything, including withdrawals to their own wallet. One per business.',
  admin: 'Everything except withdrawals. Manages the team, except other admins.',
  developer: 'API keys, webhooks, checkout configuration and the sandbox.',
  finance: 'Refunds, invoices, subscriptions, settlements, statements and disputes.',
  support: 'Customers, orders, refunds, the point of sale and dispute replies.',
  cashier: 'The point of sale, and looking up payments. Cannot refund.',
  viewer: 'Read-only access to everything except developer settings.',
};

export function can(role: MemberRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/**
 * Whether `actor` may give `target` role to someone, or change/remove a member
 * who currently holds `current`.
 *
 * `current` is undefined for a new invitation.
 */
export function canAssign(actor: MemberRole, target: MemberRole, current?: MemberRole): boolean {
  if (!can(actor, 'team:manage')) return false;
  // Ownership moves by no route in M06: never granted, never taken.
  if (target === 'owner' || current === 'owner') return false;
  // Admins are the owner's to appoint and to remove.
  if (target === 'admin' || current === 'admin') return actor === 'owner';
  return true;
}

/** Roles an invitation may carry, in the order the portal lists them. */
export const INVITABLE_ROLES: readonly MemberRole[] = ['admin', 'developer', 'finance', 'support', 'cashier', 'viewer'];
