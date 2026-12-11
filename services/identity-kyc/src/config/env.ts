import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

export const kycEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('identity'),
  JWT_PUBLIC_KEY: z.string().min(1),
  KYC_SERVICE_PORT: z.coerce.number().int().positive().default(3003),
  MONEY_SERVICE_URL: z.string().url().default('http://localhost:3006'),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  INTERNAL_API_KEY: z.string().default('dev-internal-key'),
  /**
   * AES-256-GCM key for the identity fields OCR reads off a document — name,
   * document number, date of birth (M01 §1 "PII field-level AES-256-GCM").
   * The same 32-byte key the auth service uses for its secrets.
   */
  FIELD_ENCRYPTION_KEY: z.string().min(1),
  /** Sandbox: auto-approve Tier 1 on submit; higher tiers require review. */
  AUTO_APPROVE_TIER1: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  /**
   * Who may review KYC and KYB cases until the admin RBAC module (M13) gives
   * the platform roles — the rule the merchant and engagement services already
   * follow. Empty in development: any signed-in account may review, but never
   * its own case. A deployment must set it.
   */
  PLATFORM_REVIEWER_IDS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  /** A case waiting longer than this for a reviewer is overdue (admin #9 "SLA aging"). */
  KYC_REVIEW_SLA_HOURS: z.coerce.number().positive().default(24),
  KYC_JOBS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false'),
  KYC_JOB_TICK_MS: z.coerce.number().int().positive().default(15 * 60_000),
});

export type KycEnv = z.infer<typeof kycEnvSchema>;

export function loadKycEnv(): KycEnv {
  const env = defineEnv(kycEnvSchema);
  const problems = deploymentProblems(env);
  if (problems.length > 0) {
    throw new Error(`Refusing to start the identity service in ${env.NODE_ENV}:\n  - ${problems.join('\n  - ')}`);
  }
  return env;
}

/** Development defaults that must not reach a real deployment — refused at boot, by name. */
export function deploymentProblems(env: KycEnv): string[] {
  const deployed = env.NODE_ENV === 'production' || env.NODE_ENV === 'staging';
  if (!deployed) return [];
  const problems: string[] = [];
  if (env.INTERNAL_API_KEY === 'dev-internal-key') problems.push('INTERNAL_API_KEY is the development default');
  if (env.PLATFORM_REVIEWER_IDS.length === 0) {
    problems.push('PLATFORM_REVIEWER_IDS is empty, which would let any signed-in account review identity cases');
  }
  if (env.AUTO_APPROVE_TIER1) problems.push('AUTO_APPROVE_TIER1 is on, which approves identities with nobody looking');
  return problems;
}
