/**
 * Payments posting schemes S6-S9 (M03), documented with worked numbers in
 * `docs/posting-schemes.md` §3b.
 *
 * The bodies moved to `@finfusion/ledger-kit` so the payments service — which
 * is what actually initiates these movements — posts the same schemes the money
 * service validates against.
 */
export { paymentTemplates, paymentIdem } from '@finfusion/ledger-kit';
