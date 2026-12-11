/**
 * Exact minor-unit math.
 *
 * Moved to `@finfusion/ledger-kit` in M03: the payments service converts
 * user-typed major amounts too, and two implementations of `toMinor` is how a
 * three-decimal currency ends up off by a factor of ten in one service only.
 */
export { toMinor, toMajor, mulRate } from '@finfusion/ledger-kit';
