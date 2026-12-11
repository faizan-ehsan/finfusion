import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

export const paymentsEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('payments'),
  JWT_PUBLIC_KEY: z.string().min(1),
  PAYMENTS_SERVICE_PORT: z.coerce.number().int().positive().default(3007),

  /** Sibling services this one calls. */
  MONEY_SERVICE_URL: z.string().url().default('http://localhost:3006'),
  USER_PROFILE_SERVICE_URL: z.string().url().default('http://localhost:3004'),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  /** Rewards (P7.3): the outbox forwards the events that earn them. */
  ENGAGEMENT_SERVICE_URL: z.string().url().default('http://localhost:3010'),
  /** For resolving a tier on unattended runs, where there is no token. */
  KYC_SERVICE_URL: z.string().url().default('http://localhost:3003'),
  INTERNAL_API_KEY: z.string().min(8).default('dev-internal-key'),

  /**
   * Fee on an internal P2P send, in basis points. Zero by default: moving money
   * between two accounts on the same ledger costs the platform nothing, and a
   * fee that exists only because the code supports one is a product decision
   * nobody made. The scheme (S2) still carries a fee leg so turning it on is a
   * config change, not a migration.
   */
  P2P_FEE_BPS: z.coerce.number().int().nonnegative().max(10_000).default(0),

  /**
   * Platform convenience fee on a bill payment, in basis points, charged on top
   * of what the biller receives (S10).
   *
   * Zero by default, for the same reason as `P2P_FEE_BPS`: the scheme carries a
   * fee leg so enabling one is config rather than a migration, but a fee that
   * exists only because the code supports one is a product decision nobody made.
   *
   * Note this is **not** the late surcharge. That comes from the biller, varies
   * per biller, and is money the biller receives — it is part of the amount, not
   * of this fee. Conflating them would show the user a platform fee for being
   * late when the platform charged nothing.
   */
  BILL_FEE_BPS: z.coerce.number().int().nonnegative().max(10_000).default(0),

  /**
   * Step-up threshold in USD *major* units. A send valued at or above this
   * requires a token minted after a fresh TOTP/re-auth challenge.
   */
  STEP_UP_USD_THRESHOLD: z.coerce.number().nonnegative().default(1000),

  /** Velocity window: max number of sends per rolling hour, per sender. */
  VELOCITY_MAX_SENDS_PER_HOUR: z.coerce.number().int().positive().default(20),

  /** How long a fetched reference rate stays usable, in seconds. */
  FX_RATE_CACHE_SECONDS: z.coerce.number().int().positive().default(30),

  /**
   * HMAC key for payment-link tokens. No default on purpose: a shared fallback
   * would make every deployment that forgot to set one forgeable, and the
   * symptom — links that work — looks exactly like success.
   */
  LINK_TOKEN_SECRET: z.string().min(16),

  /** Where a shareable link points. */
  PUBLIC_WEB_URL: z.string().url().default('http://localhost:3000'),

  LINK_DEFAULT_EXPIRY_DAYS: z.coerce.number().int().positive().max(365).default(30),

  /**
   * Ceiling on a single guest payment, in MAJOR units.
   *
   * Guest checkout is the one path where value enters without a debit from an
   * existing account — S9 sources it from the GUEST clearing account, which
   * nothing settles in the sandbox. Uncapped, that is a URL a stranger can use
   * to mint balance.
   */
  LINK_GUEST_MAX_AMOUNT: z.coerce.number().int().positive().default(500),

  /** Guest payments accepted per link per rolling hour. */
  LINK_GUEST_MAX_PER_HOUR: z.coerce.number().int().positive().default(20),

  /** Attempts at one scheduled occurrence before it is marked failed. */
  SCHEDULE_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).default(3),

  /** First retry delay; doubles each attempt. */
  SCHEDULE_RETRY_BASE_SECONDS: z.coerce.number().int().positive().default(60),

  /**
   * Consecutive failed occurrences before the schedule is paused.
   *
   * A standing order against an account that plainly cannot pay should stop and
   * say so, not retry monthly forever while the user assumes their rent is
   * handled.
   */
  SCHEDULE_PAUSE_AFTER_FAILURES: z.coerce.number().int().positive().default(3),

  // --- Top-ups, donations, vouchers (M04 §4) ---------------------------------

  /**
   * Platform fee on a mobile top-up, in basis points.
   *
   * Zero by default, like the other two. Donations deliberately have no such
   * setting at all: `providerPayment` refuses a fee on one, so the absence here
   * is the product decision rather than a value someone could change.
   */
  TOPUP_FEE_BPS: z.coerce.number().int().nonnegative().max(10_000).default(0),

  /**
   * How long a voucher stays redeemable.
   *
   * Vouchers expire because `LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING` is a real
   * obligation that would otherwise grow forever. A year is long enough that
   * nobody loses a gift to the calendar and short enough that the balance means
   * something.
   */
  VOUCHER_EXPIRY_DAYS: z.coerce.number().int().positive().max(3_650).default(365),

  // --- Remittance (M04 §4, screens 43–44) ------------------------------------

  /**
   * How long a quoted rate is honoured, in seconds.
   *
   * Ninety seconds, and the two failure modes pull in opposite directions. Too
   * short and a person typing an IBAN watches the price expire under them; too
   * long and we are writing free options on a currency pair, because anyone can
   * hold a quote and fund it only if the market moves their way. Ninety seconds
   * is long enough to finish a form and short enough that the option is worth
   * roughly nothing.
   */
  REMIT_QUOTE_TTL_SECONDS: z.coerce.number().int().positive().max(3_600).default(90),

  /**
   * How many times an unreachable corridor partner is retried before the
   * transfer is refunded.
   *
   * Bounded on purpose. A transfer that retries forever is money frozen
   * indefinitely behind a partner outage nobody is watching — the sender would
   * rather have it back and try again than have it in limbo.
   */
  REMIT_MAX_ATTEMPTS: z.coerce.number().int().positive().max(20).default(4),

  /** First retry delay; doubles each attempt. */
  REMIT_RETRY_BASE_SECONDS: z.coerce.number().int().positive().default(30),

  // --- Mass payouts (M04 §4, screens 46–47) ----------------------------------

  /**
   * How many items one worker pass pays before committing and yielding.
   *
   * Fifty, and the two failure modes pull against each other. Too small and a
   * 10,000-row batch takes 200 passes of scheduling overhead; too large and the
   * worker holds one batch for minutes, reports no progress while it does, and
   * loses the whole chunk's work if the process dies — which for a payroll run
   * is the difference between "8,950 paid, resuming" and "we do not know".
   *
   * Fifty is roughly a second of work, so progress on screen 47 moves visibly
   * and a crash costs at most a second of it.
   */
  PAYOUT_CHUNK_SIZE: z.coerce.number().int().positive().max(1_000).default(50),

  // --- Savings (M04 §4, screens 54–56) ---------------------------------------

  /**
   * The most one round-up may move, when the user does not set their own.
   *
   * Five units. Not unlimited, and the default matters more than most: without
   * a ceiling a 0.01 payment rounded to the nearest 100.00 moves 99.99 out of
   * somebody's wallet to save them a penny — a feature behaving exactly as
   * specified and completely unacceptable.
   */
  SAVINGS_DEFAULT_ROUND_UP_CAP_MINOR: z.coerce.bigint().positive().default(5_00n),

  /**
   * The smallest term deposit.
   *
   * A hundred units, because below that the daily accrual truncates to zero and
   * the product would take somebody's money and pay them nothing. Better to
   * refuse than to look like it is working.
   */
  SAVINGS_TERM_MIN_MINOR: z.coerce.bigint().positive().default(100_00n),

  /**
   * Simulated annual rates by term length, in basis points.
   *
   * Longer money is worth more, and the ladder has to be monotonic or a user
   * can earn more by committing for less — which a test asserts. These are
   * *simulated*: nothing here tracks a market, and the projection screen says so.
   */
  SAVINGS_RATE_30_BPS: z.coerce.number().int().nonnegative().max(10_000).default(300),
  SAVINGS_RATE_90_BPS: z.coerce.number().int().nonnegative().max(10_000).default(450),
  SAVINGS_RATE_180_BPS: z.coerce.number().int().nonnegative().max(10_000).default(600),
  SAVINGS_RATE_365_BPS: z.coerce.number().int().nonnegative().max(10_000).default(800),

  /**
   * The most days of profit one accrual pass will catch up per pocket.
   *
   * Each day is a separate posting, so an unbounded catch-up means a deposit
   * dormant for a year does 365 round-trips in one tick while every other
   * deposit waits behind it. Ninety closes a normal outage in one pass and
   * spreads a pathological one over several, and because each day is keyed on
   * its own date nothing is ever skipped or repeated by the split.
   */
  SAVINGS_MAX_CATCHUP_DAYS: z.coerce.number().int().positive().max(3_650).default(90),

  // --- Auto-pay and bill reminders (M04 §4) ----------------------------------

  /** How often the runner re-examines an active rule that has nothing to do. */
  AUTOPAY_CHECK_INTERVAL_HOURS: z.coerce.number().int().positive().max(168).default(6),

  /** Attempts at one billing period before the period is given up on. */
  AUTOPAY_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).default(3),

  /** First retry delay within a period; doubles each attempt. */
  AUTOPAY_RETRY_BASE_SECONDS: z.coerce.number().int().positive().default(3_600),

  /**
   * Consecutive failed *periods* before the rule pauses itself.
   *
   * Lower than the scheduler's, deliberately. A standing order retries monthly;
   * a bill that cannot be paid two months running has already gone to a
   * collections notice, and the useful thing is to stop and say so rather than
   * keep trying quietly.
   */
  AUTOPAY_PAUSE_AFTER_FAILURES: z.coerce.number().int().positive().default(2),

  /**
   * Hard ceiling on the cap a rule may carry, in USD major units.
   *
   * The tier's per-transaction limit is the real bound and is checked at
   * creation with step-up. This is a second, lower one that does not move with
   * verification level: agreeing in advance to pay "whatever the bill says"
   * deserves a number nobody can raise by getting verified.
   */
  AUTOPAY_MAX_CAP_USD: z.coerce.number().positive().default(2_000),

  /** How many days before a bill is due to remind a user who has no rule. */
  BILL_REMINDER_DAYS_BEFORE: z.coerce.number().int().nonnegative().max(28).default(3),

  // --- Receipts and object storage (M03 §4, §9) ------------------------------
  S3_ENDPOINT: z.string().url().default('http://localhost:9000'),
  S3_REGION: z.string().default('us-east-1'),
  /**
   * The shared bucket from Phase 0, not one of its own. Receipts live under a
   * `receipts/<userId>/` prefix inside it, so there is one bucket to point at
   * and one lifecycle policy to set rather than one per artefact type.
   */
  S3_BUCKET: z.string().default('finfusion-local'),
  S3_ACCESS_KEY: z.string().default('finfusion'),
  S3_SECRET_KEY: z.string().default('finfusion_dev_pw'),
  /**
   * Short on purpose. A receipt upload is a few kilobytes; if object storage
   * has not answered in five seconds it is not going to, and the worker is
   * better off retrying with backoff than holding a connection open.
   */
  S3_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  RECEIPT_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).default(5),
  RECEIPT_RETRY_BASE_SECONDS: z.coerce.number().int().positive().default(10),
});

export type PaymentsEnv = z.infer<typeof paymentsEnvSchema>;

export function loadPaymentsEnv(): PaymentsEnv {
  return defineEnv(paymentsEnvSchema);
}
