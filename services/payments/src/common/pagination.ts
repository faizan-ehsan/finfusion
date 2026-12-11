/**
 * Cursor pagination per api-standards §4 — re-exported from `@finfusion/dto`,
 * which owns the API's cross-cutting shapes. See that module for why there is
 * exactly one implementation.
 */
export {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  parseLimit,
  encodeCursor,
  decodeCursor,
  toPage,
  wholeList,
  limitedList,
  type Page,
  type PageMeta,
} from '@finfusion/dto';
