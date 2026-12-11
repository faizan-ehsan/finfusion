import { z } from 'zod';

/**
 * Base environment schema shared by every service. Individual services extend
 * this with their own keys via `defineEnv(schema)`. Fail-fast on boot: an
 * invalid environment throws before the service starts (12-factor).
 */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DEMO_MODE: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  // Infra (optional at base level; services that need them re-require via extension)
  DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),
  KAFKA_BROKERS: z.string().optional(),
  RABBITMQ_URL: z.string().optional(),
  MONGO_URL: z.string().optional(),
  ELASTIC_URL: z.string().url().optional(),
  CLICKHOUSE_URL: z.string().url().optional(),

  // Object storage
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_BUCKET: z.string().optional(),

  // Observability
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),

  // Auth (base64-encoded PEM). Required by services that verify/sign JWTs.
  JWT_PUBLIC_KEY: z.string().optional(),
  JWT_PRIVATE_KEY: z.string().optional(),
  JWT_ACCESS_TTL: z.coerce.number().int().positive().default(900),
  JWT_REFRESH_TTL: z.coerce.number().int().positive().default(2592000),
  FIELD_ENCRYPTION_KEY: z.string().optional(),

  PORT: z.coerce.number().int().positive().default(3000),
  SERVICE_NAME: z.string().default('finfusion-service'),
});

export type BaseEnv = z.infer<typeof baseEnvSchema>;

/**
 * Validate `process.env` (or a provided record) against a schema.
 * Throws a readable error listing every invalid/missing key.
 */
export function defineEnv<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  source: Record<string, string | undefined> = process.env,
): z.infer<TSchema> {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return result.data as z.infer<TSchema>;
}

/** Helper: decode a base64-encoded PEM key back to its PEM string. */
export function decodePem(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf8');
}
