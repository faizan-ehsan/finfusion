// Public API of the FinFusion platform template.
export { PlatformModule } from './platform.module.js';
export type { PlatformOptions } from './platform.module.js';
export { bootstrapService } from './bootstrap.js';
export type { BootstrapOptions } from './bootstrap.js';
export { assertDeployable, platformDeploymentProblems, DEV_INTERNAL_API_KEY } from './deployment.js';

export { AllExceptionsFilter } from './filters/all-exceptions.filter.js';
export { MetricsService } from './metrics/metrics.service.js';
export { MetricsInterceptor } from './metrics/metrics.interceptor.js';
// Metric primitives are re-exported so services declare business metrics
// without taking a direct dependency on the metrics backend (prom-client).
export { Counter, Gauge, Histogram, Registry } from 'prom-client';
export { HealthModule } from './health/health.module.js';
export { HEALTH_INDICATORS } from './health/health.tokens.js';

// Rate-limit decorators, re-exported for the same reason as the metric
// primitives: this module owns the ThrottlerModule wiring, so a service should
// be able to tighten or skip a route's limit (doc 16 §6, "per-route rate-limit
// classes") without declaring its own @nestjs/throttler dependency.
export { Throttle, SkipThrottle } from '@nestjs/throttler';

export { JwtAuthGuard, AccessTokenVerifier, defaultJwksUrl, STATIC_KID } from './auth/jwt-auth.guard.js';
export { Public, RequiresStepUp, CurrentUser, IS_PUBLIC_KEY, REQUIRES_STEP_UP } from './auth/decorators.js';
export type { AuthUser } from './auth/decorators.js';

// The audit-log hook (M00): `@Audited('action')` on a route, a sink per service.
export { Audited, AuditInterceptor, LogAuditSink, AUDITED } from './audit/audit.interceptor.js';
export type { AuditEvent, AuditSink, AuditedOptions } from './audit/audit.interceptor.js';

export { IdempotencyService } from './idempotency/idempotency.service.js';
// Redis is exposed via a factory for the same reason the metric primitives are
// re-exported: services get a cache client without each declaring its own
// ioredis dependency, and the backing library can be swapped in one place.
// (A factory rather than a re-export because ioredis is CJS `export =`.)
export { createRedis } from './cache/redis.factory.js';
export type { Redis, RedisOptions } from 'ioredis';
export { TraceContext } from './trace/trace-context.js';
export type { RequestContext } from './trace/trace-context.js';
export { TraceMiddleware } from './trace/trace.middleware.js';

// Documents: the one PDF writer, shared by payments (receipts, statements) and
// the merchant suite (invoices). See `documents/pdf.ts` for what it does not do.
export { A4, PdfPage, renderPdf, renderPdfPages, sanitise, widthOf } from './documents/pdf.js';
export type { FontName, PdfMeta } from './documents/pdf.js';
