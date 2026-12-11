import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  DomainError,
  ErrorCode,
  ErrorHttpStatus,
  buildErrorEnvelope,
  type ErrorDetail,
} from '@finfusion/dto';
import { TraceContext } from '../trace/trace-context.js';

/**
 * Global exception filter. Renders every error into the uniform envelope
 * `{ error: { code, message, traceId, details? } }` (api-standards §3).
 * Never leaks stack traces or internal messages to clients.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const traceId = TraceContext.traceId();

    // 1) Domain errors carry a stable code + status.
    if (exception instanceof DomainError) {
      const status = ErrorHttpStatus[exception.code] ?? 400;
      res.status(status).json(buildErrorEnvelope(exception.code, exception.message, traceId, exception.details));
      return;
    }

    // 2) NestJS HttpExceptions (incl. validation pipe).
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      const { code, message, details } = normalizeHttpException(status, response);
      if (status >= 500) this.logger.error({ err: exception }, 'Unhandled HTTP exception');
      res.status(status).json(buildErrorEnvelope(code, message, traceId, details));
      return;
    }

    // 3) Anything else = internal error. Log full detail, return safe message.
    this.logger.error({ err: exception }, 'Unhandled exception');
    res
      .status(500)
      .json(buildErrorEnvelope(ErrorCode.INTERNAL, 'An unexpected error occurred.', traceId));
  }
}

function normalizeHttpException(
  status: number,
  response: string | object,
): { code: string; message: string; details?: ErrorDetail[] } {
  const codeByStatus: Record<number, string> = {
    400: ErrorCode.VALIDATION_ERROR,
    401: ErrorCode.UNAUTHENTICATED,
    403: ErrorCode.FORBIDDEN,
    404: ErrorCode.NOT_FOUND,
    409: ErrorCode.CONFLICT,
    429: ErrorCode.RATE_LIMITED,
  };
  const code = codeByStatus[status] ?? (status >= 500 ? ErrorCode.INTERNAL : ErrorCode.VALIDATION_ERROR);

  if (typeof response === 'string') return { code, message: response };

  const body = response as { message?: string | string[]; error?: string };
  if (Array.isArray(body.message)) {
    // class-validator produces an array of messages.
    const details: ErrorDetail[] = body.message.map((m) => ({ issue: m }));
    return { code, message: 'Validation failed.', details };
  }
  return { code, message: body.message ?? body.error ?? 'Request failed.' };
}
