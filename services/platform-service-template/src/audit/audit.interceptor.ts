import {
  Injectable,
  Logger,
  SetMetadata,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Observable, tap } from 'rxjs';
import type { AuthUser } from '../auth/decorators.js';
import { TraceContext } from '../trace/trace-context.js';

/**
 * The audit-log hook (M00 §2 "audit-log hook interface", §4 "AuditInterceptor
 * emits audit events for annotated routes").
 *
 * A route opts in with `@Audited('card.reveal')`. After the handler finishes —
 * successfully or not — the interceptor hands an `AuditEvent` to the service's
 * `AuditSink`: who, what, which resource, the outcome, and the trace id that
 * ties it to every log line and downstream call of the same request.
 *
 * ## Why a sink, and why the default only logs
 *
 * Where audit records live is a per-service decision. The auth service keeps
 * its own `audit_log` table because sign-in history is a product feature
 * (screen 92's activity list); the ledger's journal *is* its audit trail. The
 * template therefore owns the *when* and the *shape*, and a service supplies
 * the *where* by passing `audit.sink` to `PlatformModule.forRoot`. With no sink
 * the event is written as one structured `audit` log line — never dropped, and
 * already shipped wherever the service's logs go.
 *
 * ## What it never records
 *
 * Request bodies. An audit event says that `card.reveal` happened to card X;
 * it must not become a second copy of the PAN it was protecting. Only route
 * parameters (ids) are captured, and a sink that wants more must ask for it
 * explicitly.
 */
export const AUDITED = 'audited';

export interface AuditedOptions {
  /** Route parameter holding the resource id (default `id`). */
  resourceParam?: string;
}

/** Marks a route as audited under `action` (dotted, e.g. `kyc.case.decided`). */
export const Audited = (action: string, options: AuditedOptions = {}) =>
  SetMetadata(AUDITED, { action, ...options });

export interface AuditEvent {
  action: string;
  service: string;
  actorId: string | null;
  roles: string[];
  resourceId: string | null;
  method: string;
  path: string;
  outcome: 'success' | 'failure';
  /** The error's `code` (or name) when the outcome is `failure`. */
  errorCode?: string;
  traceId: string;
  at: string;
}

export interface AuditSink {
  record(event: AuditEvent): void | Promise<void>;
}

/** The default sink: one structured `audit` line in the service's own log. */
export class LogAuditSink implements AuditSink {
  private readonly log = new Logger('audit');

  record(event: AuditEvent): void {
    this.log.log({ audit: event }, `audit ${event.action} ${event.outcome}`);
  }
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly service: string,
    private readonly sink: AuditSink = new LogAuditSink(),
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.getAllAndOverride<({ action: string } & AuditedOptions) | undefined>(
      AUDITED,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (!meta || ctx.getType() !== 'http') return next.handle();

    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const base = {
      action: meta.action,
      service: this.service,
      actorId: req.user?.sub ?? null,
      roles: req.user?.roles ?? [],
      resourceId: (req.params?.[meta.resourceParam ?? 'id'] as string | undefined) ?? null,
      method: req.method,
      path: req.originalUrl ?? req.url,
    };
    const emit = (outcome: AuditEvent['outcome'], errorCode?: string) => {
      const event: AuditEvent = {
        ...base,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        traceId: TraceContext.traceId(),
        at: new Date().toISOString(),
      };
      // An audit sink failing must not fail the request it is recording: the
      // action has already happened. It is logged loudly instead.
      void Promise.resolve()
        .then(() => this.sink.record(event))
        .catch((e: unknown) => new Logger('audit').error(`audit sink failed for ${event.action}: ${String(e)}`));
    };

    return next.handle().pipe(
      tap({
        next: () => emit('success'),
        error: (e: unknown) => {
          const err = e as { code?: string; name?: string; response?: { error?: { code?: string } } };
          emit('failure', err?.response?.error?.code ?? err?.code ?? err?.name ?? 'error');
        },
      }),
    );
  }
}
