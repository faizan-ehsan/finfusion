import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

/**
 * The engagement service's configuration (M07, ADR-019).
 *
 * Each sibling URL is written on one line with its `localhost:<port>` default:
 * `scripts/restart-all.ps1` discovers relocated ports by reading exactly that
 * shape from every `env.ts`.
 *
 * The product numbers — fees, shares, limits — are the project owner's answers
 * (ADR-019 §2). They are configuration so a rate change is not a code change,
 * but they are still money rules: a change is asked first, not made.
 */
const minor = (fallback: number) => z.coerce.number().int().nonnegative().default(fallback);
const bps = (fallback: number) => z.coerce.number().int().min(0).max(10_000).default(fallback);

export const engagementEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('engagement'),
  JWT_PUBLIC_KEY: z.string().min(1),
  ENGAGEMENT_SERVICE_PORT: z.coerce.number().int().positive().default(3010),

  MONEY_SERVICE_URL: z.string().url().default('http://localhost:3006'),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  KYC_SERVICE_URL: z.string().url().default('http://localhost:3003'),
  PROFILE_SERVICE_URL: z.string().url().default('http://localhost:3004'),
  PAYMENTS_SERVICE_URL: z.string().url().default('http://localhost:3007'),

  INTERNAL_API_KEY: z.string().min(8).default('dev-internal-key'), // see deploymentProblems()

  /** The web app, for links in notifications and documents. */
  WEB_URL: z.string().url().default('http://localhost:3000'),

  /**
   * The length of a loan "day", in seconds (ADR-019 §6). 60 in the sandbox, so
   * a 30-day loan is due in 30 minutes; 86 400 in production. Read in exactly
   * one place — `SandboxClock`.
   */
  ENGAGEMENT_SANDBOX_DAY_SECONDS: z.coerce.number().int().positive().default(60),

  /** How often the workers wake: OTP expiry, rewards, loans, statements. */
  ENGAGEMENT_TICK_MS: z.coerce.number().int().positive().default(5000),

  /** Object storage for agent documents and generated statements. */
  S3_ENDPOINT: z.string().url().default('http://localhost:9000'),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('finfusion-local'),
  S3_ACCESS_KEY: z.string().default('finfusion'),
  S3_SECRET_KEY: z.string().default('finfusion_dev_pw'),
  S3_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),

  /**
   * Who may approve agents and run campaigns until the admin RBAC module (M13)
   * gives the platform roles — the same interim rule as the merchant service's
   * dispute reviewers. Empty in development (any signed-in account, never the
   * applicant themselves); a deployment must set it.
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

  // --- Agent cash (ADR-019 §2; S31–S35) --------------------------------------
  /** FinFusion pays the agent this share of a cash-in. 50 bps = 0.5%. */
  AGENT_CASHIN_COMMISSION_BPS: bps(50),
  /** The customer pays this on a cash-out. 150 bps = 1.5%. */
  AGENT_CASHOUT_FEE_BPS: bps(150),
  /** …but never less than this. 1 500 paisa = Rs 15. */
  AGENT_CASHOUT_MIN_FEE_MINOR: minor(1_500),
  /** The agent's share of the cash-out fee. */
  AGENT_CASHOUT_AGENT_SHARE_BPS: bps(6_000),
  /** The super-agent's share of the cash-out fee (FinFusion's when there is none). */
  AGENT_CASHOUT_SUPER_SHARE_BPS: bps(1_000),
  /** Rs 50,000 per cash-in or cash-out. */
  AGENT_MAX_PER_OPERATION_MINOR: minor(5_000_000),
  /** Rs 100,000 per customer per day, in each direction. */
  AGENT_DAILY_PER_CUSTOMER_MINOR: minor(10_000_000),
  /** How long a customer's one-time code is good for. (Five tries and three sends are `CODE_RULES`.) */
  AGENT_OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),

  // --- Rewards (ADR-019 §2; S36–S38) ------------------------------------------
  /** One point per this much qualifying PKR spend. 10 000 paisa = Rs 100. */
  POINTS_EARN_UNIT_MINOR: minor(10_000),
  /** What one point is worth. 10 paisa: ten points = Rs 1. */
  POINT_VALUE_MINOR: minor(10),
  /**
   * Which movements earn points and cashback. Not P2P by default: two people
   * sending the same money back and forth would earn on every lap. A money
   * rule like the others — change it by asking, then here.
   */
  REWARDS_SPEND_METRICS: z
    .string()
    .default('bill,topup,merchant')
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter((x): x is 'bill' | 'topup' | 'merchant' | 'p2p' => ['bill', 'topup', 'merchant', 'p2p'].includes(x)),
    ),
  /** The fewest points a person can redeem at once. */
  POINTS_MIN_REDEEM: z.coerce.number().int().positive().default(500),
  /** The inviter's reward for their 1st–4th, 5th–9th and 10th-on friend. */
  REFERRAL_INVITER_TIERS_MINOR: z
    .string()
    .default('20000,30000,50000')
    .transform((v) => v.split(',').map((x) => BigInt(x.trim()))),
  /** The new user's reward. */
  REFERRAL_INVITEE_MINOR: minor(10_000),
  /** A first payment at least this large qualifies a referral. Rs 500. */
  REFERRAL_QUALIFYING_MINOR: minor(50_000),
  // --- Nano-loans (ADR-019 §2, §4; S39–S42) ---------------------------------
  LOAN_MIN_MINOR: minor(100_000),
  LOAN_MAX_MINOR: minor(2_500_000),
  /** Sandbox days (`SandboxClock`): 30 → due in half an hour. */
  LOAN_TERM_DAYS: z.coerce.number().int().positive().default(30),
  /** 500 bps = the 5% flat charge. */
  LOAN_CHARGE_BPS: bps(500),
  /** Once per installment, once it is overdue. Rs 100. */
  LOAN_LATE_FEE_MINOR: minor(10_000),
  /** Default and write-off this many days after the due date. */
  LOAN_DEFAULT_AFTER_DAYS: z.coerce.number().int().positive().default(30),
  /** The lending pool is a limit on the receivable, not an account (ADR-019 §4). Rs 5,000,000. */
  LOANS_POOL_LIMIT_MINOR: minor(500_000_000),
  /**
   * The feature flag on lending (Shared Context: "feature flags for risky
   * features"). `false` stops *new* loans — eligibility says why, `POST /loans`
   * answers 503 `lending_paused` — while every open loan can still be repaid,
   * and the jobs still mark overdue and default on time: a pause must never
   * strand someone halfway through repaying. On by default: this is a sandbox.
   */
  ENGAGEMENT_LOANS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  // --- The monthly statement run (M07 §1, §9; migration 0006) ----------------
  /** Make every moved wallet's statement once its month has closed. */
  STATEMENTS_MONTHLY_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  /** Wallets per pass of the run — a batch, so a busy month is spread over minutes, not one burst. */
  STATEMENTS_BATCH: z.coerce.number().int().positive().max(200).default(25),
  /** Abuse limits on promo codes: wrong codes per hour, redemptions per 30 days. */
  PROMO_MAX_WRONG_PER_HOUR: z.coerce.number().int().positive().default(5),
  PROMO_MAX_PER_30_DAYS: z.coerce.number().int().positive().default(3),
});

export type EngagementEnv = z.infer<typeof engagementEnvSchema>;

/** The development defaults a deployment must never run with. */
export const DEV_INTERNAL_API_KEY = 'dev-internal-key';
export const DEV_S3_SECRET_KEY = 'finfusion_dev_pw';

/**
 * What would make this environment unsafe to deploy — empty in development.
 *
 * The merchant service's rule (Phase 6 threat model), applied from the first
 * commit here rather than found later: the well-known internal key would let
 * anyone call `/internal/*`, an empty reviewer list lets any signed-in account
 * approve agents, and a 60-second day would make every loan fall due in half an
 * hour. `staging` is held to the same rules except the clock.
 */
export function deploymentProblems(env: EngagementEnv): string[] {
  if (env.NODE_ENV !== 'staging' && env.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  if (env.INTERNAL_API_KEY === DEV_INTERNAL_API_KEY) problems.push('INTERNAL_API_KEY is the development default');
  if (env.S3_SECRET_KEY === DEV_S3_SECRET_KEY) problems.push('S3_SECRET_KEY is the development default');
  if (env.PLATFORM_REVIEWER_IDS.length === 0) problems.push('PLATFORM_REVIEWER_IDS is empty, which would let any signed-in account approve agents');
  if (env.NODE_ENV === 'production' && env.ENGAGEMENT_SANDBOX_DAY_SECONDS !== 86_400) {
    problems.push(`ENGAGEMENT_SANDBOX_DAY_SECONDS is ${env.ENGAGEMENT_SANDBOX_DAY_SECONDS}; a production day is 86400 seconds`);
  }
  return problems;
}

export function loadEngagementEnv(): EngagementEnv {
  const env = defineEnv(engagementEnvSchema);
  const problems = deploymentProblems(env);
  if (problems.length > 0) {
    throw new Error(`Refusing to start the engagement service in ${env.NODE_ENV}:\n  - ${problems.join('\n  - ')}`);
  }
  return env;
}
