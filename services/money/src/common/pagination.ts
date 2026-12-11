/**
 * Cursor pagination per api-standards §4.
 *
 * The implementation moved to `@finfusion/dto` in M03, when the payments
 * service also began returning lists. That package already owns the API's other
 * cross-cutting shape (the error envelope), and two answers to "what does
 * `limit` mean" is how a uniform API stops being uniform.
 *
 * This module stays as the money service's local entry point so existing
 * imports keep working.
 */
export {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  parseLimit,
  encodeCursor,
  decodeCursor,
  toPage,
  wholeList,
  type Page,
  type PageMeta,
} from '@finfusion/dto';
