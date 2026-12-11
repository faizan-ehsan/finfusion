/**
 * @finfusion/ledger-kit — the single source of truth for how money is *named*
 * and *shaped* on the ledger.
 *
 * The posting engine itself stays in the money service (it owns the database,
 * the advisory locks and the invariant job). What lives here is everything a
 * calling service needs in order to describe a movement correctly: the account
 * code grammar, and the canonical posting schemes S1-S42.
 */
export {
  coa,
  parseAccountCode,
  type AccountRef,
  type AccountType,
  type UserSub,
  type MerchantSub,
  MERCHANT_SUBS,
  type AgentSub,
  AGENT_SUBS,
} from './accounts.js';
export {
  assertBalanced,
  toWireEntry,
  type LedgerEntryInput,
  type LedgerPosting,
  type WireEntry,
} from './entry.js';
export { templates } from './templates.js';
export { toMinor, toMajor, mulRate } from './money-math.js';
export { paymentTemplates, paymentIdem } from './payment-templates.js';
export {
  paymentsIiTemplates,
  paymentsIiIdem,
  providerIdem,
  PROVIDER_ROUTING,
  type ProviderKind,
} from './payments-ii-templates.js';
export { cardTemplates, cardIdem } from './card-templates.js';
export {
  merchantTemplates,
  merchantIdem,
  type BucketSplit,
  type CustomerSide,
  type PaymentAmounts,
} from './merchant-templates.js';
export {
  engagementTemplates,
  engagementIdem,
  AGENT_ASSET,
  LOYALTY_CAMPAIGN,
} from './engagement-templates.js';
