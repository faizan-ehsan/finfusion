import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { PlatformThrottlerGuard } from './throttle/throttle-tracker.js';
import { LoggerModule } from 'nestjs-pino';
import { buildLoggerParams } from './logging/logger.js';
import { MetricsModule } from './metrics/metrics.module.js';
import { HealthModule } from './health/health.module.js';
import { JwtAuthGuard } from './auth/jwt-auth.guard.js';
import { TraceMiddleware } from './trace/trace.middleware.js';
import { AuditInterceptor, type AuditSink } from './audit/audit.interceptor.js';

export interface PlatformOptions {
  serviceName: string;
  isDev?: boolean;
  jwtPublicKeyBase64?: string;
  /** Rate limit: requests per window (default 300 / 60s). */
  rateLimit?: { limit: number; ttlSeconds: number };
  /**
   * Where `@Audited` routes record to. Defaults to a structured `audit` log
   * line; a service with its own audit table passes a sink that writes there.
   */
  audit?: { sink?: AuditSink };
}

/**
 * The foundation every FinFusion service imports. Provides structured logging
 * with traceId, Prometheus metrics, health probes, global rate limiting, and a
 * global JWT auth guard (routes opt out with @Public), and the audit hook
 * (routes opt in with @Audited). Register once in a
 * service's root module: `PlatformModule.forRoot({ serviceName: 'wallet', ... })`.
 */
@Module({})
export class PlatformModule implements NestModule {
  static forRoot(options: PlatformOptions): DynamicModule {
    const isDev = options.isDev ?? process.env.NODE_ENV === 'development';
    const rate = options.rateLimit ?? { limit: 300, ttlSeconds: 60 };

    return {
      module: PlatformModule,
      global: true,
      imports: [
        LoggerModule.forRoot(buildLoggerParams(options.serviceName, isDev)),
        ThrottlerModule.forRoot([{ limit: rate.limit, ttl: rate.ttlSeconds * 1000 }]),
        MetricsModule,
        HealthModule,
      ],
      providers: [
        // Authentication first, then the throttler: the throttler counts per
        // verified account where there is one, so it needs `req.user` set
        // (`throttle/throttle-tracker.ts`). A request that fails authentication
        // is refused before it is counted, which costs nothing — the verifier
        // checks the environment key locally and refetches the JWKS at most
        // once every 30 seconds.
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) =>
            new JwtAuthGuard(reflector, options.jwtPublicKeyBase64),
          inject: [Reflector],
        },
        { provide: APP_GUARD, useClass: PlatformThrottlerGuard },
        {
          provide: APP_INTERCEPTOR,
          useFactory: (reflector: Reflector) =>
            new AuditInterceptor(reflector, options.serviceName, options.audit?.sink),
          inject: [Reflector],
        },
      ],
      exports: [MetricsModule],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TraceMiddleware).forRoutes('*');
  }
}
