import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

export const notifyEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('notify'),
  JWT_PUBLIC_KEY: z.string().min(1),
  NOTIFICATION_SERVICE_PORT: z.coerce.number().int().positive().default(3005),
  /**
   * An address, not `localhost`: Node resolves `localhost` to `::1` first, and
   * MailHog in Docker listens on IPv4 — so the first email after an idle spell
   * waited out Windows' 21-second connect timeout and failed, and the merchant
   * outbox retried every invoice email up to six times. Found in P6.5.
   */
  SMTP_HOST: z.string().default('127.0.0.1'),
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  MAIL_FROM: z.string().default('FinFusion <no-reply@finfusion.local>'),
});

export type NotifyEnv = z.infer<typeof notifyEnvSchema>;

export function loadNotifyEnv(): NotifyEnv {
  return defineEnv(notifyEnvSchema);
}
