/**
 * Posting schemes S1-S5 (roadmap/10-chart-of-accounts-and-posting-schemes.md).
 *
 * The bodies moved to `@finfusion/ledger-kit` in M03 so the payments service
 * posts the *same* schemes rather than a second copy that could drift. This
 * module remains the money service's local entry point.
 */
export { templates } from '@finfusion/ledger-kit';
