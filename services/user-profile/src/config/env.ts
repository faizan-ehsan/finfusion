import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

export const profileEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('identity'),
  JWT_PUBLIC_KEY: z.string().min(1),
  PROFILE_SERVICE_PORT: z.coerce.number().int().positive().default(3004),
});

export type ProfileEnv = z.infer<typeof profileEnvSchema>;

export function loadProfileEnv(): ProfileEnv {
  return defineEnv(profileEnvSchema);
}
