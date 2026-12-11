/**
 * Chart-of-accounts codes.
 *
 * The definitions moved to `@finfusion/ledger-kit` in M03, when the payments
 * service also needed to name ledger accounts. This module stays as the money
 * service's local entry point so every existing import keeps working and there
 * is still one obvious place to look inside this service.
 */
export {
  coa,
  parseAccountCode,
  type AccountRef,
  type AccountType,
  type UserSub,
} from '@finfusion/ledger-kit';
