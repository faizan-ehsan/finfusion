import type { Params } from 'nestjs-pino';
import { TraceContext } from '../trace/trace-context.js';

/**
 * Structured JSON logging (pino) with traceId on every line. In development,
 * logs are pretty-printed; in other envs they are JSON for ingestion by ELK.
 */
export function buildLoggerParams(serviceName: string, isDev: boolean): Params {
  return {
    pinoHttp: {
      name: serviceName,
      level: process.env.LOG_LEVEL ?? 'info',
      // Attach traceId to every log line from the async context.
      mixin() {
        return { traceId: TraceContext.traceId() };
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.body.password',
          'req.body.pin',
          'req.body.otp',
          '*.cardNumber',
          '*.cvv',
          '*.privateKey',
        ],
        censor: '[REDACTED]',
      },
      autoLogging: true,
      transport: isDev
        ? { target: 'pino-pretty', options: { singleLine: true, colorize: true } }
        : undefined,
    },
  };
}
