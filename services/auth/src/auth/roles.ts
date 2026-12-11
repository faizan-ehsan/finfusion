/**
 * Roles derived from a user's KYC tier.
 *
 * Lives on its own because more than one place mints tokens (ordinary login and
 * step-up), and two copies of this mapping would eventually disagree — at which
 * point stepping up would silently grant or drop a role, which is the one thing
 * a re-authentication flow must never do.
 */
export function rolesFor(tier: string): string[] {
  return tier === 'business' ? ['user', 'business'] : ['user'];
}
