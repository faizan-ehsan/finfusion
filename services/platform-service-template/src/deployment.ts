/**
 * Development defaults that every service shares and that must never reach a
 * real deployment. `bootstrapService` refuses to start, by name, when one is
 * present in `staging` or `production`.
 *
 * Phase 0–7 audit: identity-kyc, merchant and engagement already refused to
 * boot with the development `INTERNAL_API_KEY`; the other six services did not,
 * and three of them (money, notification, user-profile) do not declare the key
 * in their environment schema at all — their internal routes fall back to
 * `'dev-internal-key'` when it is unset. A deployment that forgot the variable
 * would have accepted the key printed in this repository's READMEs on every
 * internal route of those services. Checking here, once, covers every service
 * that boots through the template, including ones not written yet.
 *
 * Development and test are untouched: the local stack keeps working with the
 * defaults in `.env.example`.
 */
export const DEV_INTERNAL_API_KEY = 'dev-internal-key';

export function platformDeploymentProblems(env: Record<string, string | undefined>): string[] {
  const deployed = env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
  if (!deployed) return [];
  const problems: string[] = [];
  const key = env.INTERNAL_API_KEY;
  if (!key) {
    problems.push('INTERNAL_API_KEY is not set, so internal routes would accept the development default');
  } else if (key === DEV_INTERNAL_API_KEY) {
    problems.push('INTERNAL_API_KEY is the development default');
  }
  return problems;
}

/** Throws a readable error listing every problem; returns quietly otherwise. */
export function assertDeployable(serviceName: string, env: Record<string, string | undefined> = process.env): void {
  const problems = platformDeploymentProblems(env);
  if (problems.length > 0) {
    throw new Error(`Refusing to start the ${serviceName} service in ${env.NODE_ENV}:\n  - ${problems.join('\n  - ')}`);
  }
}
