import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

/** Auth service environment: requires DB + JWT keys + field-encryption key. */
export const authEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('identity'),
  JWT_PRIVATE_KEY: z.string().min(1),
  JWT_PUBLIC_KEY: z.string().min(1),
  FIELD_ENCRYPTION_KEY: z.string().min(1),
  ISSUER: z.string().default('finfusion'),
  AUTH_SERVICE_PORT: z.coerce.number().int().positive().default(3002),
  OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  MAX_FAILED_LOGINS: z.coerce.number().int().positive().default(5),
  LOCKOUT_MINUTES: z.coerce.number().int().positive().default(15),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  INTERNAL_API_KEY: z.string().default('dev-internal-key'),
  /** Email OTPs through the notification service (MailHog in development) as well as logging them. */
  OTP_EMAIL_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false'),
  /** How long a password-accepted login waits for its second factor. */
  MFA_CHALLENGE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** Days a signing key signs before the next one takes over; 0 turns rotation off. */
  JWT_KEY_ROTATION_DAYS: z.coerce.number().int().min(0).default(30),
  /** The maintenance job: expired OTPs and MFA challenges, and key rotation. */
  AUTH_JOBS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v !== 'false'),
  AUTH_JOB_TICK_MS: z.coerce.number().int().positive().default(60 * 60_000),
  // WebAuthn / passkeys (relying party)
  RP_ID: z.string().default('localhost'),
  RP_NAME: z.string().default('FinFusion'),
  RP_ORIGIN: z.string().default('http://localhost:3000'),
});

export type AuthEnv = z.infer<typeof authEnvSchema>;

export function loadAuthEnv(): AuthEnv {
  return defineEnv(authEnvSchema);
}
