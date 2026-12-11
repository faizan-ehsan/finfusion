/**
 * What an API key may do on the server API — granular, per P06 §Security
 * ("granular perms"). Separate from the team permissions in `access/rbac.ts`:
 * those describe people in the portal, these describe a server integration,
 * and a key for "create checkout sessions from my shop's backend" should not
 * also be able to issue refunds.
 */
export const API_PERMISSIONS = [
  'checkout:write',
  'payments:read',
  'payments:write',
  'refunds:write',
  'customers:read',
  'customers:write',
  'invoices:read',
  'invoices:write',
  'subscriptions:read',
  'subscriptions:write',
  'settlements:read',
  'disputes:read',
] as const;

export type ApiPermission = (typeof API_PERMISSIONS)[number];

/** Named bundles the portal offers, so most keys never need a checklist. */
export const API_PERMISSION_PRESETS: Record<string, readonly ApiPermission[]> = {
  /** Everything. The default for a merchant's own backend. */
  full: API_PERMISSIONS,
  /** A storefront that only starts checkouts and reads their outcome. */
  checkout: ['checkout:write', 'payments:read'],
  /** Reporting and reconciliation — reads only. */
  read_only: API_PERMISSIONS.filter((p) => p.endsWith(':read')),
};
