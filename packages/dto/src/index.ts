export {
  ErrorCode,
  ErrorHttpStatus,
  DomainError,
  buildErrorEnvelope,
} from './errors.js';
export type { ErrorCodeValue, ErrorDetail, ErrorEnvelope } from './errors.js';
export {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  parseLimit,
  encodeCursor,
  decodeCursor,
  toPage,
  wholeList,
  limitedList,
} from './pagination.js';
export type { PageQuery, PageMeta, Page } from './pagination.js';
