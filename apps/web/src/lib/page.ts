/**
 * The list envelope every endpoint returns.
 *
 * Doc 12 §4: "List responses always `{ data: [], meta: {} }`". Mirrored here
 * rather than imported from `@finfusion/dto`, because that package is a
 * workspace dependency of the *services* and pulling it into the browser bundle
 * for two type declarations would ship Zod schemas and error classes the client
 * never uses.
 *
 * ## `hasMore` is worth reading, not ignoring
 *
 * A clear-down before P4.10 found twenty-nine endpoints returning a bare
 * `{ data }`, and — more subtly — eight that would have claimed `hasMore: false`
 * on a list a `?limit=` had truncated. The services now answer honestly, which
 * only helps if the client acts on it: a screen showing twenty of a hundred rows
 * should say so rather than look complete.
 */
export interface PageMeta {
  /** Null on routes that cap with `?limit=` but have no cursor. */
  nextCursor: string | null;
  hasMore: boolean;
}

export interface Page<T> {
  data: T[];
  meta: PageMeta;
}
