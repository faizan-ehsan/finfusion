/**
 * Uniform error envelope + stable error-code registry (per api-standards §3).
 * Every API error across the platform uses this shape:
 *   { error: { code, message, traceId, details? } }
 */

/** Stable, snake_case error codes. Extend as domains are added — never rename. */
export const ErrorCode = {
  // Generic
  VALIDATION_ERROR: 'validation_error',
  UNAUTHENTICATED: 'unauthenticated',
  FORBIDDEN: 'forbidden',
  STEP_UP_REQUIRED: 'step_up_required',
  NOT_FOUND: 'not_found',
  CONFLICT: 'conflict',
  RATE_LIMITED: 'rate_limited',
  INTERNAL: 'internal_error',
  SERVICE_UNAVAILABLE: 'service_unavailable',
  // Money / domain (used from later phases)
  IDEMPOTENCY_CONFLICT: 'idempotency_conflict',
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  LIMIT_EXCEEDED: 'limit_exceeded',
  QUOTE_EXPIRED: 'quote_expired',
  DECLINED: 'declined',
  UNDER_REVIEW: 'under_review',
  /**
   * A well-formed bulk request in which **no row** can be processed.
   *
   * Distinct from `validation_error` (400), which means the request itself was
   * malformed — a missing column, an unclosed quote, a file over the row cap.
   * This one says the request was understood and every row inside it was
   * refused, which is a 422: the content is unprocessable, not the syntax.
   *
   * Added in P4.7 for M04 §APIs' "422 validation w/ per-row payout details".
   * The per-row part matters as much as the status: a 10,000-row payroll file
   * rejected with "invalid batch" is a file nobody can fix.
   */
  UNPROCESSABLE_ROWS: 'unprocessable_rows',
  /**
   * The business must finish verification first (M06) — a live API key, a live
   * payment. A code of its own rather than a plain `forbidden`, because the
   * client's answer is different: `forbidden` means "you may not", this means
   * "you may, once verified", and the portal turns it into a link to KYB.
   */
  KYB_REQUIRED: 'kyb_required',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorDetail {
  field?: string;
  issue: string;
  /**
   * The 1-based line in the uploaded file this detail refers to.
   *
   * Only meaningful for bulk endpoints. Present so a client can put an error
   * against the row the user is looking at — which is the whole difference
   * between a 10,000-row payroll file somebody can fix and one they have to
   * re-check by hand.
   */
  row?: number;
  /** The offending value, echoed back so it can be found in a large file. */
  value?: string;
}

export interface ErrorEnvelope {
  error: {
    /*
     * `string`, not `ErrorCodeValue | string`.
     *
     * The union was doing nothing: `string` swallows every literal in it, so
     * the type gave no autocomplete and rejected nothing. It read as a
     * constraint and was not one — which is worse than the plain type, because
     * somebody adding a code might reasonably expect the union to catch a typo.
     *
     * It is deliberately not narrowed to `ErrorCodeValue`: a client parsing an
     * envelope may receive a code from a newer server than it was built
     * against, and a type that refuses to represent that would make forward
     * compatibility a cast.
     */
    code: string;
    message: string;
    traceId: string;
    details?: ErrorDetail[];
  };
}

/** Default HTTP status for each error code (used by the exception filter). */
export const ErrorHttpStatus: Record<ErrorCodeValue, number> = {
  [ErrorCode.VALIDATION_ERROR]: 400,
  [ErrorCode.UNAUTHENTICATED]: 401,
  [ErrorCode.FORBIDDEN]: 403,
  [ErrorCode.STEP_UP_REQUIRED]: 403,
  [ErrorCode.NOT_FOUND]: 404,
  [ErrorCode.CONFLICT]: 409,
  [ErrorCode.RATE_LIMITED]: 429,
  [ErrorCode.INTERNAL]: 500,
  [ErrorCode.SERVICE_UNAVAILABLE]: 503,
  [ErrorCode.IDEMPOTENCY_CONFLICT]: 409,
  [ErrorCode.INSUFFICIENT_FUNDS]: 422,
  [ErrorCode.LIMIT_EXCEEDED]: 422,
  [ErrorCode.QUOTE_EXPIRED]: 409,
  [ErrorCode.DECLINED]: 402,
  [ErrorCode.UNDER_REVIEW]: 202,
  [ErrorCode.UNPROCESSABLE_ROWS]: 422,
  [ErrorCode.KYB_REQUIRED]: 403,
};

/** Domain error carrying a stable code; the exception filter renders it. */
export class DomainError extends Error {
  constructor(
    public readonly code: ErrorCodeValue,
    message: string,
    public readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function buildErrorEnvelope(
  // `string` for the reason given on `ErrorEnvelope.error.code` above: the
  // union was swallowed by `string` and constrained nothing.
  code: string,
  message: string,
  traceId: string,
  details?: ErrorDetail[],
): ErrorEnvelope {
  return { error: { code, message, traceId, ...(details ? { details } : {}) } };
}
