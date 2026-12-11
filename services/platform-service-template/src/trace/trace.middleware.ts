import { Injectable, type NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { TraceContext } from './trace-context.js';

/**
 * Establishes the per-request trace context. Reuses an inbound `x-request-id`
 * (propagated from the gateway) or generates one, and echoes it back on the
 * response so clients and downstream services share the same traceId.
 */
@Injectable()
export class TraceMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const inbound = req.header('x-request-id');
    const traceId = inbound && inbound.length > 0 ? inbound : randomUUID();
    const idempotencyKey = req.header('idempotency-key') ?? undefined;

    res.setHeader('x-request-id', traceId);

    TraceContext.run({ traceId, idempotencyKey }, () => {
      // Expose on the request for framework integrations (pino, filters).
      (req as Request & { traceId?: string }).traceId = traceId;
      next();
    });
  }
}
