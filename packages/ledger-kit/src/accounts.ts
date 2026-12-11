/**
 * Chart-of-accounts code builders. Format: TYPE:OWNER:ASSET[:SUB]
 * (see roadmap/10-chart-of-accounts-and-posting-schemes.md).
 *
 * These live in a shared package rather than inside the money service because
 * from M03 onward more than one service needs to name a ledger account. Two
 * copies of the string `LIABILITY:USER:${id}:${asset}:AVAILABLE` is exactly the
 * kind of duplication that silently breaks the per-asset balance invariant the
 * first time one copy is edited.
 */
export type AccountType = 'ASSET' | 'LIABILITY' | 'INCOME' | 'EXPENSE' | 'EQUITY';
export type UserSub = 'AVAILABLE' | 'HELD' | 'PENDING';

/**
 * Where a merchant's money sits (M06, `docs/posting-schemes.md` §3f).
 *
 * `DISPUTED` is an addition to doc 10, which lists the other three: a dispute
 * freeze (S26) needs a place that is neither available, pending nor reserve,
 * or the portal's balance card cannot say what is frozen and why.
 */
export type MerchantSub = 'PENDING_SETTLEMENT' | 'SETTLED' | 'RESERVE' | 'DISPUTED';
export const MERCHANT_SUBS: readonly MerchantSub[] = [
  'PENDING_SETTLEMENT',
  'SETTLED',
  'RESERVE',
  'DISPUTED',
];

/**
 * Where an agent's money sits (M07, `docs/posting-schemes.md` §3g).
 *
 * `FLOAT` is doc 10's; `COMMISSION` is an addition — kept apart from the float
 * so a float reconciliation is about cash and nothing else.
 */
export type AgentSub = 'FLOAT' | 'COMMISSION';
export const AGENT_SUBS: readonly AgentSub[] = ['FLOAT', 'COMMISSION'];

/** A campaign code inside an account code: upper-case, digits, underscore. */
const CONTEXT_CODE = /^[A-Z0-9_]{1,40}$/;

export interface AccountRef {
  code: string;
  type: AccountType;
  ownerRef: string | null;
  asset: string;
}

export const coa = {
  /** LIABILITY:USER:<id>:<asset>:<sub> — what we owe the user. */
  user(userId: string, asset: string, sub: UserSub = 'AVAILABLE'): AccountRef {
    return {
      code: `LIABILITY:USER:${userId}:${asset}:${sub}`,
      type: 'LIABILITY',
      ownerRef: userId,
      asset,
    };
  },
  /** EQUITY:SYSTEM:DEMO_TREASURY:<asset> — source of sandbox funds. */
  demoTreasury(asset: string): AccountRef {
    return {
      code: `EQUITY:SYSTEM:DEMO_TREASURY:${asset}`,
      type: 'EQUITY',
      ownerRef: 'SYSTEM',
      asset,
    };
  },
  /** INCOME:SYSTEM:FEES:<domain>:<asset> — fee revenue. */
  fees(domain: string, asset: string): AccountRef {
    return {
      code: `INCOME:SYSTEM:FEES:${domain}:${asset}`,
      type: 'INCOME',
      ownerRef: 'SYSTEM',
      asset,
    };
  },
  /** ASSET:SYSTEM:CLEARING:<context>:<asset> — transient two-phase legs. */
  clearing(context: string, asset: string): AccountRef {
    return {
      code: `ASSET:SYSTEM:CLEARING:${context}:${asset}`,
      type: 'ASSET',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * ASSET:SYSTEM:SETTLEMENT:<context>:<asset> — funds handed to an external
   * rail and awaiting reconciliation against that rail's statement (M13).
   *
   * Distinct from CLEARING on purpose: clearing is an *internal* transient leg
   * that nets to zero within one operation (the two halves of an FX convert),
   * whereas settlement holds a real external position that only clears when the
   * counterparty confirms. Conflating them would make reconciliation meaningless.
   */
  settlement(context: string, asset: string): AccountRef {
    return {
      code: `ASSET:SYSTEM:SETTLEMENT:${context}:${asset}`,
      type: 'ASSET',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId> — money the user has set
   * aside in a named pocket (S12).
   *
   * A separate builder rather than a fourth `UserSub` value, deliberately.
   * Widening `UserSub` would make `coa.user(u, asset, 'SAVINGS')` compile and
   * produce a five-segment code with no pocket id in it — every pocket the user
   * owns would collapse into one balance, and the mistake would look correct at
   * the call site. Requiring the id as an argument makes the wrong code
   * unwritable rather than merely discouraged.
   */
  savingsPocket(userId: string, asset: string, pocketId: string): AccountRef {
    // `:` is the segment separator, so a pocket id containing one would shift
    // every following segment and silently re-point the posting at another
    // account. Refuse instead of encoding it.
    if (pocketId.includes(':')) throw new Error('pocket id must not contain ":"');
    if (!pocketId) throw new Error('missing pocket id');
    return {
      code: `LIABILITY:USER:${userId}:${asset}:SAVINGS:${pocketId}`,
      type: 'LIABILITY',
      ownerRef: userId,
      asset,
    };
  },

  /**
   * LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:<asset> — the value of vouchers sold
   * and not yet redeemed (S11).
   *
   * A liability, not settlement: no money has left the platform, the platform
   * has simply stopped owing the buyer and started owing whoever holds the
   * voucher. See `docs/posting-schemes.md` §3c.
   */
  vouchersOutstanding(asset: string): AccountRef {
    return {
      code: `LIABILITY:SYSTEM:VOUCHERS_OUTSTANDING:${asset}`,
      type: 'LIABILITY',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * EXPENSE:SYSTEM:PROFIT_PAID:<asset> — profit credited to term deposits (S13).
   *
   * An expense rather than a reduction of equity: it is a cost of running the
   * savings product in the period it accrues, and the income statement should
   * say so.
   */
  profitPaid(asset: string): AccountRef {
    return {
      code: `EXPENSE:SYSTEM:PROFIT_PAID:${asset}`,
      type: 'EXPENSE',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * LIABILITY:SYSTEM:REMIT_PAYABLE:<asset> — funds owed to a payout partner in
   * the receive currency, before the partner has been paid (S15).
   */
  remitPayable(asset: string): AccountRef {
    return {
      code: `LIABILITY:SYSTEM:REMIT_PAYABLE:${asset}`,
      type: 'LIABILITY',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * LIABILITY:MERCHANT:<id>:<asset>:<sub> — what the platform owes a merchant
   * (S21–S29).
   *
   * A liability like a user's balance, and covered by the same I4 guard: the
   * ledger refuses to take any merchant bucket below zero, so "the merchant
   * cannot cover it" is always an explicit branch in the merchant service and
   * never a negative balance.
   */
  merchant(merchantId: string, asset: string, sub: MerchantSub): AccountRef {
    if (!merchantId || merchantId.includes(':')) throw new Error('invalid merchant id');
    return {
      code: `LIABILITY:MERCHANT:${merchantId}:${asset}:${sub}`,
      type: 'LIABILITY',
      ownerRef: merchantId,
      asset,
    };
  },

  /**
   * EXPENSE:SYSTEM:LOSSES:<context>:<asset> — what the platform absorbs.
   *
   * `DISPUTES`: a lost dispute a merchant could not cover (S28), recovered from
   * later settlements (S23). `CHARGEBACKS`: a won representment whose cardholder
   * had already spent the money (S30). `LOANS`: principal written off when a
   * nano-loan defaults (S41), credited back if it is repaid after all (S42).
   * An expense, not a reduction of equity,
   * because it is a cost of running the acquiring product in the period it
   * happens — and when a merchant repays, crediting the same account reverses
   * the cost where the income statement booked it.
   */
  losses(context: 'DISPUTES' | 'CHARGEBACKS' | 'LOANS', asset: string): AccountRef {
    return {
      code: `EXPENSE:SYSTEM:LOSSES:${context}:${asset}`,
      type: 'EXPENSE',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * LIABILITY:AGENT:<id>:<asset>:<sub> — what the platform owes an agent
   * (S31–S35). Covered by I4 like every liability: an agent with too little
   * float cannot do a cash-in.
   */
  agent(agentId: string, asset: string, sub: AgentSub): AccountRef {
    if (!agentId || agentId.includes(':')) throw new Error('invalid agent id');
    return {
      code: `LIABILITY:AGENT:${agentId}:${asset}:${sub}`,
      type: 'LIABILITY',
      ownerRef: agentId,
      asset,
    };
  },

  /** EXPENSE:SYSTEM:AGENT_COMMISSION:<asset> — what FinFusion pays agents for cash-in (S31). */
  agentCommissionExpense(asset: string): AccountRef {
    return {
      code: `EXPENSE:SYSTEM:AGENT_COMMISSION:${asset}`,
      type: 'EXPENSE',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * EXPENSE:SYSTEM:REWARDS:<campaign>:<asset> — a campaign's payouts (doc 10;
   * S36, S37). The campaign code is part of the account, so each campaign's
   * spend is its own balance.
   */
  rewards(campaign: string, asset: string): AccountRef {
    if (!CONTEXT_CODE.test(campaign)) throw new Error('campaign code must be A-Z, 0-9 or _, at most 40');
    return {
      code: `EXPENSE:SYSTEM:REWARDS:${campaign}:${asset}`,
      type: 'EXPENSE',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * LIABILITY:SYSTEM:LOYALTY_POINTS:<asset> — the value of points earned and
   * not yet redeemed (S37, S38). A promise of money, so a liability from the
   * moment it is made (ADR-019 §3).
   */
  loyaltyPoints(asset: string): AccountRef {
    return {
      code: `LIABILITY:SYSTEM:LOYALTY_POINTS:${asset}`,
      type: 'LIABILITY',
      ownerRef: 'SYSTEM',
      asset,
    };
  },

  /**
   * ASSET:SYSTEM:LOANS_RECEIVABLE:<asset> — nano-loan principal the customers
   * owe (S39–S42). Principal only, so its balance is the outstanding principal
   * of every open loan (ADR-019 §4).
   */
  loansReceivable(asset: string): AccountRef {
    return {
      code: `ASSET:SYSTEM:LOANS_RECEIVABLE:${asset}`,
      type: 'ASSET',
      ownerRef: 'SYSTEM',
      asset,
    };
  },
};

const ACCOUNT_TYPES: readonly AccountType[] = ['ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY'];
const USER_SUBS: readonly string[] = ['AVAILABLE', 'HELD', 'PENDING'];

/**
 * Inverse of the builders above: turns a stored account code back into an
 * `AccountRef`. Used by the internal posting endpoint, where the caller supplies
 * a code as a string and we must not trust its shape.
 *
 * Deliberately strict — an unrecognised shape throws rather than guessing,
 * because a mis-parsed `asset` would silently break the per-asset balance
 * invariant (I1).
 */
export function parseAccountCode(code: string): AccountRef {
  const parts = code.split(':');
  if (parts.length < 4) throw new Error('expected at least TYPE:OWNER:...:ASSET');

  const type = parts[0] as AccountType;
  if (!ACCOUNT_TYPES.includes(type)) throw new Error(`unknown account type "${parts[0]}"`);

  const owner = parts[1]!;

  // LIABILITY:USER:<id>:<asset>:<sub>
  // LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId>   (S12 — six segments)
  if (owner === 'USER') {
    const [, , userId, asset, sub, pocketId] = parts;
    if (!userId) throw new Error('missing user id');
    if (!asset) throw new Error('missing asset');

    // The savings shape is parsed explicitly rather than by relaxing the length
    // check. This function is on the money service's posting write path, so
    // whatever it accepts can be written to the ledger: "six segments is fine"
    // would also admit `LIABILITY:USER:u1:USD:AVAILABLE:anything`, and a typo
    // there posts to an account nobody reconciles.
    if (sub === 'SAVINGS') {
      if (parts.length !== 6) throw new Error('savings accounts are TYPE:USER:<id>:<asset>:SAVINGS:<pocketId>');
      if (!pocketId) throw new Error('missing pocket id');
      return { code, type, ownerRef: userId, asset };
    }

    if (parts.length !== 5) throw new Error('user accounts are TYPE:USER:<id>:<asset>:<sub>');
    if (!USER_SUBS.includes(sub!)) throw new Error(`unknown sub-account "${sub}"`);
    return { code, type, ownerRef: userId, asset };
  }

  // LIABILITY:MERCHANT:<id>:<asset>:<sub>   (M06, exactly five segments)
  //
  // Parsed as strictly as the user shape, for the same reason: this runs on the
  // posting write path, so whatever it accepts can be written to the ledger. A
  // typo'd sub-account would be a bucket nobody settles and nobody reconciles.
  if (owner === 'MERCHANT') {
    if (type !== 'LIABILITY') throw new Error('merchant accounts are liabilities');
    if (parts.length !== 5) throw new Error('merchant accounts are LIABILITY:MERCHANT:<id>:<asset>:<sub>');
    const [, , merchantId, asset, sub] = parts;
    if (!merchantId) throw new Error('missing merchant id');
    if (!asset) throw new Error('missing asset');
    if (!(MERCHANT_SUBS as readonly string[]).includes(sub!)) {
      throw new Error(`unknown merchant sub-account "${sub}"`);
    }
    return { code, type, ownerRef: merchantId, asset };
  }

  // LIABILITY:AGENT:<id>:<asset>:<sub>   (M07, exactly five segments)
  if (owner === 'AGENT') {
    if (type !== 'LIABILITY') throw new Error('agent accounts are liabilities');
    if (parts.length !== 5) throw new Error('agent accounts are LIABILITY:AGENT:<id>:<asset>:<sub>');
    const [, , agentId, asset, sub] = parts;
    if (!agentId) throw new Error('missing agent id');
    if (!asset) throw new Error('missing asset');
    if (!(AGENT_SUBS as readonly string[]).includes(sub!)) throw new Error(`unknown agent sub-account "${sub}"`);
    return { code, type, ownerRef: agentId, asset };
  }

  if (owner !== 'SYSTEM') throw new Error(`unknown owner "${owner}"`);

  // EQUITY:SYSTEM:DEMO_TREASURY:<asset>      (4 parts)
  // INCOME:SYSTEM:FEES:<domain>:<asset>      (5 parts)
  // ASSET:SYSTEM:CLEARING:<context>:<asset>  (5 parts)
  const asset = parts[parts.length - 1]!;
  if (parts.length > 5) throw new Error('too many segments');
  if (!asset) throw new Error('missing asset');
  return { code, type, ownerRef: 'SYSTEM', asset };
}
