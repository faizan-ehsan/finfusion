import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

/**
 * Each sibling URL is written on one line with its `localhost:<port>` default.
 * `scripts/restart-all.ps1` discovers relocated ports by reading exactly that
 * shape from every `env.ts`, and a default split across two lines is a sibling
 * that silently keeps pointing at the documented port after a relocation.
 */
export const merchantEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('merchant'),
  JWT_PUBLIC_KEY: z.string().min(1),
  MERCHANT_SERVICE_PORT: z.coerce.number().int().positive().default(3009),

  MONEY_SERVICE_URL: z.string().url().default('http://localhost:3006'),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  /** Rewards (P7.3): the outbox forwards the events that earn them. */
  ENGAGEMENT_SERVICE_URL: z.string().url().default('http://localhost:3010'),
  KYC_SERVICE_URL: z.string().url().default('http://localhost:3003'),
  PROFILE_SERVICE_URL: z.string().url().default('http://localhost:3004'),
  PAYMENTS_SERVICE_URL: z.string().url().default('http://localhost:3007'),
  CARD_SERVICE_URL: z.string().url().default('http://localhost:3008'),

  INTERNAL_API_KEY: z.string().min(8).default('dev-internal-key'), // see deploymentProblems()

  /**
   * Where the hosted checkout page lives — the web app (ADR-016). Used to build
   * the `url` a checkout session answers with, so it must be the origin a
   * customer's browser can reach, not a service port.
   */
  WEB_URL: z.string().url().default('http://localhost:3000'),

  /**
   * AES-256 key, hex, for the secrets this service must be able to read back:
   * API-key HMAC secrets (a request signature can only be checked by someone
   * holding the secret) and webhook signing secrets. Same shape and same honesty
   * as `CARD_VAULT_KEY` (ADR-012): the default is a development key in the
   * repository, validated for length rather than stretched into shape.
   */
  MERCHANT_SECRET_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'MERCHANT_SECRET_KEY must be 64 hex characters (32 bytes) for AES-256')
    .default('8c1e4b7a2d9f06135e8a7c4b1d2f9e0a3b6c8d1e4f7a0b3c6d9e2f5a8b1c4d7e'),

  /**
   * The length of a settlement "day", in seconds (ADR-014 §6). 60 in the
   * sandbox, so T+2 is two minutes and the 90-day reserve an hour and a half;
   * 86 400 in production. Read in exactly one place — `SandboxClock`.
   */
  MERCHANT_SANDBOX_DAY_SECONDS: z.coerce.number().int().positive().default(60),

  /** How often the workers wake: KYB sync, webhook delivery, settlement, billing. */
  MERCHANT_TICK_MS: z.coerce.number().int().positive().default(5000),

  /** The webhook dispatcher's own, faster tick — see `jobs/webhooks.job.ts`. */
  MERCHANT_WEBHOOK_TICK_MS: z.coerce.number().int().positive().default(1000),

  /**
   * Webhook endpoints may be `http://localhost` in the sandbox, because the
   * demo shop runs on this machine. Off, only public `https` URLs are accepted —
   * a webhook URL is a request this service makes on a merchant's say-so, and
   * pointing it at an internal address is the textbook SSRF.
   */
  MERCHANT_WEBHOOKS_ALLOW_LOCAL: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  /**
   * Object storage for dispute evidence (P6.8) — the same MinIO the payments
   * service keeps receipts in, under the `merchant/` prefix.
   */
  S3_ENDPOINT: z.string().url().default('http://localhost:9000'),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('finfusion-local'),
  S3_ACCESS_KEY: z.string().default('finfusion'),
  S3_SECRET_KEY: z.string().default('finfusion_dev_pw'),
  S3_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),

  /**
   * Who may review disputes (admin screen #27), until the admin RBAC module
   * (M13) gives the platform roles: a comma-separated list of user ids. Empty
   * — the development default — lets any signed-in account in, as admin KYC
   * does today; a deployment sets it. Either way a party to a dispute can
   * never review it (`DisputesService.assertReviewer`).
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
});

export type MerchantEnv = z.infer<typeof merchantEnvSchema>;

/** The development defaults a deployment must never run with. */
export const DEV_INTERNAL_API_KEY = 'dev-internal-key';
export const DEV_MERCHANT_SECRET_KEY = '8c1e4b7a2d9f06135e8a7c4b1d2f9e0a3b6c8d1e4f7a0b3c6d9e2f5a8b1c4d7e';
export const DEV_S3_SECRET_KEY = 'finfusion_dev_pw';

/**
 * What would make this environment unsafe to deploy — empty in development.
 *
 * Found by the Phase 6 audit's threat model (`docs/threat-model/m06-merchant.md`).
 * Every default above is chosen so `pnpm dev` works on a laptop with nothing set,
 * and five of them are exactly wrong anywhere else: the repository's own AES key
 * would decrypt every API-key and webhook secret; the well-known internal key
 * would let anyone call `/internal/*`; local webhooks are SSRF by design; an empty
 * reviewer list lets any signed-in account decide disputes; and a 60-second day
 * would settle real money every two minutes. A deployment that forgets one of
 * them should not start, rather than start and be quietly unsafe.
 *
 * `staging` is held to the same rules as `production` except for the clock —
 * a staging sandbox may keep a short day so T+2 can be watched.
 */
export function deploymentProblems(env: MerchantEnv): string[] {
  if (env.NODE_ENV !== 'staging' && env.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  if (env.INTERNAL_API_KEY === DEV_INTERNAL_API_KEY) problems.push('INTERNAL_API_KEY is the development default');
  if (env.MERCHANT_SECRET_KEY.toLowerCase() === DEV_MERCHANT_SECRET_KEY) problems.push('MERCHANT_SECRET_KEY is the development key from the repository');
  if (env.S3_SECRET_KEY === DEV_S3_SECRET_KEY) problems.push('S3_SECRET_KEY is the development default');
  if (env.MERCHANT_WEBHOOKS_ALLOW_LOCAL) problems.push('MERCHANT_WEBHOOKS_ALLOW_LOCAL must be false: local webhook URLs are SSRF outside a laptop');
  if (env.PLATFORM_REVIEWER_IDS.length === 0) problems.push('PLATFORM_REVIEWER_IDS is empty, which would let any signed-in account decide disputes');
  if (env.NODE_ENV === 'production' && env.MERCHANT_SANDBOX_DAY_SECONDS !== 86_400) {
    problems.push(`MERCHANT_SANDBOX_DAY_SECONDS is ${env.MERCHANT_SANDBOX_DAY_SECONDS}; a production day is 86400 seconds`);
  }
  return problems;
}

export function loadMerchantEnv(): MerchantEnv {
  const env = defineEnv(merchantEnvSchema);
  const problems = deploymentProblems(env);
  if (problems.length > 0) {
    throw new Error(`Refusing to start the merchant service in ${env.NODE_ENV}:\n  - ${problems.join('\n  - ')}`);
  }
  return env;
}
