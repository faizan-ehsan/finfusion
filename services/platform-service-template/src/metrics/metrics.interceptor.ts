import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import { type Observable, tap } from 'rxjs';
import { MetricsService } from './metrics.service.js';

/** Records RED metrics for every HTTP request. */
@Injectable()
export class MetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const start = process.hrtime.bigint();
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    /*
     * `req.route` is Express's own populated-at-dispatch property and is not on
     * the `Request` type, so reading `.path` off it is an unchecked hop into
     * `any`. Narrowed rather than cast: the route pattern is a **metric label**,
     * and a non-string reaching Prometheus becomes a label value like
     * "[object Object]" — one cardinality explosion per distinct object.
     *
     * Falls back to `req.path`, which is the concrete URL. Less useful as a
     * label (it carries ids) but always a string.
     */
    const pattern = (req as { route?: { path?: unknown } }).route?.path;
    const route = typeof pattern === 'string' ? pattern : req.path;

    const record = () => {
      const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
      this.metrics.observe(req.method, route, res.statusCode, durationSeconds);
    };

    return next.handle().pipe(tap({ next: record, error: record }));
  }
}
