import { ValidationPipe, type INestApplication, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { toOpenApi31 } from './openapi31.js';
import { Logger } from 'nestjs-pino';
import helmet from 'helmet';
import { assertDeployable } from './deployment.js';
import { AllExceptionsFilter } from './filters/all-exceptions.filter.js';
import { MetricsInterceptor } from './metrics/metrics.interceptor.js';
import { MetricsService } from './metrics/metrics.service.js';

export interface BootstrapOptions {
  serviceName: string;
  port: number;
  /** OpenAPI title/description/version for `/api/docs`. */
  openapi?: { title?: string; description?: string; version?: string };
  /** Allowed CORS origins (default: reflect none — gateway fronts services). */
  corsOrigins?: string[];
  /**
   * Keep the request body's exact bytes on `req.rawBody` (M06).
   *
   * A request signature is computed over the bytes the client sent. Re-
   * serialising the parsed JSON would change key order or whitespace and turn
   * every valid signature into a mismatch, so a service that verifies HMACs
   * needs the original. Off by default: every other service has no use for a
   * second copy of each body.
   */
  rawBody?: boolean;
}

/**
 * Boots a FinFusion service with all platform concerns wired: security headers,
 * strict validation, uniform error envelope, RED metrics, structured logging,
 * OpenAPI docs, and graceful shutdown. Every service's main.ts calls this.
 */
export async function bootstrapService(
  appModule: Type<unknown>,
  options: BootstrapOptions,
): Promise<INestApplication> {
  // Before anything binds a port: a deployment carrying a development secret
  // stops here, by name (see `deployment.ts`).
  assertDeployable(options.serviceName);

  const app = await NestFactory.create(appModule, { bufferLogs: true, rawBody: options.rawBody ?? false });

  // Structured logging (pino) as the app logger.
  app.useLogger(app.get(Logger));

  // Security headers.
  app.use(helmet());
  if (options.corsOrigins?.length) {
    app.enableCors({ origin: options.corsOrigins, credentials: true });
  }

  // Global API prefix (health/metrics excluded so probes stay at root).
  app.setGlobalPrefix('api/v1', { exclude: ['health/live', 'health/ready', 'metrics'] });

  // Strict validation: strip unknown props, transform payloads, forbid extras.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // Uniform error envelope + RED metrics.
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new MetricsInterceptor(app.get(MetricsService)));

  // OpenAPI docs at /api/docs (JSON at /api/docs-json) — OpenAPI 3.1, as the
  // Shared Context Block requires: the generator's 3.0 document, converted
  // (`openapi31.ts`) and checked live against the 3.1 schema by
  // `scripts/verify-openapi.mjs`.
  const doc = new DocumentBuilder()
    .setTitle(options.openapi?.title ?? `FinFusion — ${options.serviceName}`)
    .setDescription(options.openapi?.description ?? 'FinFusion service API')
    .setVersion(options.openapi?.version ?? '1.0.0')
    .addBearerAuth()
    .build();
  const document = toOpenApi31(SwaggerModule.createDocument(app, doc));
  SwaggerModule.setup('api/docs', app, document);

  app.enableShutdownHooks();

  await app.listen(options.port);
  return app;
}
