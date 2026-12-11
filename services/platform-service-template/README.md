# @finfusion/platform — Platform Service Template

The shared NestJS foundation **every** FinFusion service inherits. Importing it makes a service compliant-by-default with the platform standards (logging, metrics, health, validation, uniform errors, security, auth, idempotency).

## What it provides

| Concern | Provided by |
|---|---|
| Structured JSON logging with `traceId` | `LoggerModule` (pino) + `TraceMiddleware` + `TraceContext` (AsyncLocalStorage) |
| Prometheus metrics (`/metrics`, RED + Node defaults) | `MetricsModule` + `MetricsInterceptor` |
| Health probes (`/health/live`, `/health/ready`) | `HealthModule` (terminus); services add readiness indicators via `HEALTH_INDICATORS` |
| Strict request validation | global `ValidationPipe` (whitelist + transform) in `bootstrapService` |
| Uniform error envelope `{ error: { code, message, traceId, details? } }` | `AllExceptionsFilter` |
| Security headers | `helmet` in `bootstrapService` |
| Rate limiting | `ThrottlerModule` + global `ThrottlerGuard` |
| JWT (RS256) auth, `@Public`, `@RequiresStepUp`, `@CurrentUser` | `JwtAuthGuard` + `auth/decorators` |
| Idempotency for money endpoints | `IdempotencyService` (Redis) |
| OpenAPI docs (`/api/docs`) | `bootstrapService` |
| Graceful shutdown | `bootstrapService` |

## Usage in a service

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'wallet',
      jwtPublicKeyBase64: process.env.JWT_PUBLIC_KEY,
    }),
    // ...feature modules
  ],
})
export class AppModule {}
```

```ts
// main.ts
import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';

await bootstrapService(AppModule, {
  serviceName: 'wallet',
  port: Number(process.env.PORT ?? 3000),
});
```

Routes are authenticated by default; mark exceptions with `@Public()`. Money-mutating handlers wrap their work in `IdempotencyService.run(scope, idempotencyKey, work)`.
