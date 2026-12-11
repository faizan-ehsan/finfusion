import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

export const moneyEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('money'),
  JWT_PUBLIC_KEY: z.string().min(1),
  MONEY_SERVICE_PORT: z.coerce.number().int().positive().default(3006),
  /**
   * Optional compact override for the sandbox grants, `ASSET:amount` in MAJOR
   * units. When unset, `FundingService` reads the per-asset `DEMO_FUNDING_<ASSET>`
   * variables that `.env` ships (the roadmap's convention and the source of the
   * spec figures). Two config forms that could silently disagree is how the
   * granted amounts drifted from the spec once already.
   */
  DEMO_FUNDING: z.string().optional(),
  /** FX quote time-to-live in seconds. */
  FX_QUOTE_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  /** FX spread charged on conversions, in basis points. */
  FX_SPREAD_BPS: z.coerce.number().int().nonnegative().default(50),
  /** Interval for the ledger invariant job (seconds). */
  INVARIANT_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
});

export type MoneyEnv = z.infer<typeof moneyEnvSchema>;

export function loadMoneyEnv(): MoneyEnv {
  return defineEnv(moneyEnvSchema);
}
