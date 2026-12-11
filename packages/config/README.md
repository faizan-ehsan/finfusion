# @finfusion/config

Twelve-factor configuration: every service reads its settings from the environment,
validated with zod when the process starts. A missing or malformed value stops the
service at boot with a message naming the key, instead of failing on the first
request that needs it.

## Use

```ts
import { z } from 'zod';
import { baseEnvSchema, defineEnv } from '@finfusion/config';

export const paymentsEnvSchema = baseEnvSchema.extend({
  PAYMENTS_SERVICE_PORT: z.coerce.number().int().positive().default(3007),
  DATABASE_URL: z.string().url(),   // optional in the base; this service needs it
});

export const loadPaymentsEnv = () => defineEnv(paymentsEnvSchema);
```

A service extends `baseEnvSchema` with its own keys; `defineEnv(schema)` parses
`process.env` against it and throws one error listing every missing or invalid key.

## What the base schema holds

| Group | Keys |
|---|---|
| Runtime | `NODE_ENV`, `LOG_LEVEL`, `DEMO_MODE` (default `true`) |
| Infrastructure | `DATABASE_URL`, `REDIS_URL`, `KAFKA_BROKERS`, `RABBITMQ_URL`, `MONGO_URL`, `ELASTIC_URL`, `CLICKHOUSE_URL` — optional here; a service re-requires the ones it uses |
| Object storage | `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` |
| Observability | `OTEL_EXPORTER_OTLP_ENDPOINT` |
| Auth | `JWT_PUBLIC_KEY`, `JWT_PRIVATE_KEY` (base64 PEM; `decodePem()` turns them back), `JWT_ACCESS_TTL` (900 s), `JWT_REFRESH_TTL` (30 days), `FIELD_ENCRYPTION_KEY` |

## Rules

- Only `.env.example` is committed. `.env` is created from it and filled by
  `make keys` (`scripts/generate-keys.mjs`), which writes fresh development keys.
- Development defaults are allowed so the stack starts with no setup, but never in a
  deployment. In `staging` and `production`, `bootstrapService` refuses to start a
  service whose `INTERNAL_API_KEY` is unset or the development value
  (`services/platform-service-template/src/deployment.ts`), and identity-kyc,
  merchant and engagement add their own checks (`deploymentProblems()` in each
  `config/env.ts`).
- Prefer the parsed `env` to `process.env`. Internal-route guards that still read
  `process.env.INTERNAL_API_KEY` directly are covered by the boot check above.

## Checks

```
pnpm --filter @finfusion/config test
```
