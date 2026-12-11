/**
 * The authorization decision, as pure functions over plain data.
 *
 * ## Why this file has no database and no NestJS
 *
 * P05 §Backend gives the decision a latency budget (<50 ms) and P05 §Testing
 * asks for a "control-evaluation matrix". Both are much easier to honour if the
 * *rules* are separable from the *reads*: `authorizations.service.ts` does the
 * queries, hands the facts here, and this decides. The matrix test then covers
 * every combination without a database at all, and the latency budget is about
 * the reads rather than the logic.
 *
 * The separation also removes a whole class of bug. A rule that can query is a
 * rule that can be accidentally order-dependent; these functions cannot be.
 */

export type Channel = 'online' | 'pos' | 'atm' | 'contactless';

/** Codes are stable and machine-readable; reasons are written for a person. */
export type DeclineCode =
  | 'card_frozen'
  | 'card_closed'
  | 'card_expired'
  | 'card_consumed'
  | 'wrong_currency'
  | 'channel_blocked'
  | 'international_blocked'
  | 'merchant_locked'
  | 'mcc_blocked'
  | 'limit_exceeded'
  | 'insufficient_funds'
  | 'merchant_declined'
  /*
   * The two 3-D Secure outcomes (P5.11). Neither comes from `evaluateControls`
   * — both are decided after it, by the challenge — but they are decline codes
   * like any other and belong in the one union the statement, the metrics label
   * and the event read. Until P5.11 both were recorded as `merchant_declined`,
   * which blamed the merchant's bank for the cardholder's own "not me".
   */
  | 'cardholder_declined'
  | 'authentication_failed';

export interface CardFacts {
  status: 'active' | 'frozen' | 'closed' | 'expired';
  type: 'virtual' | 'disposable' | 'physical';
  asset: string;
  expMonth: number;
  expYear: number;
  merchantLock: string | null;
  singleUseConsumed: boolean;
}

export interface ControlFacts {
  online: boolean;
  pos: boolean;
  atm: boolean;
  contactless: boolean;
  international: boolean;
  blockedMccs: string[];
}

export interface LimitFact {
  window: 'daily' | 'monthly';
  /** null means the limit covers all spend in that window. */
  mcc: string | null;
  capMinor: bigint;
  /** Already committed in this window, from the authorizations themselves. */
  usedMinor: bigint;
}

export interface AuthRequest {
  amountMinor: bigint;
  asset: string;
  mcc: string;
  channel: Channel;
  merchantId: string;
  /** ISO-3166 alpha-2. The card's home country is the issuer's, below. */
  merchantCountry: string;
}

export interface Decision {
  approved: boolean;
  code?: DeclineCode;
  reason?: string;
}

const APPROVED: Decision = { approved: true };

/**
 * The issuer's home country. A purchase anywhere else is "international" and is
 * governed by that control.
 *
 * A constant rather than a per-user field because this is a Pakistani sandbox
 * issuer and inventing a per-card home country would be modelling something
 * nobody has asked for. Named here so the assumption is visible rather than
 * buried in a comparison.
 */
export const ISSUER_COUNTRY = 'PK';

/**
 * Evaluates everything except the balance, which costs a network call and is
 * therefore checked last by the caller.
 *
 * ## Order matters, and it is chosen for the cardholder
 *
 * The checks run cheapest-and-most-explanatory first. When several reasons
 * apply, the user is told the one they can act on: a frozen card is the answer
 * even if the amount would also have exceeded a limit, because unfreezing is the
 * thing to do and "limit exceeded" would send them to the wrong screen.
 */
export function evaluateControls(
  card: CardFacts,
  controls: ControlFacts,
  limits: LimitFact[],
  request: AuthRequest,
  now: Date,
): Decision {
  // --- The card itself -------------------------------------------------------

  if (card.status === 'frozen') {
    return decline('card_frozen', 'This card is frozen. Unfreeze it to use it again.');
  }
  if (card.status === 'closed') {
    return decline('card_closed', 'This card has been closed.');
  }
  if (card.status === 'expired' || isExpired(card, now)) {
    return decline('card_expired', 'This card has expired.');
  }
  if (card.type === 'disposable' && card.singleUseConsumed) {
    return decline(
      'card_consumed',
      'This single-use card has already been used. Create a new one for your next purchase.',
    );
  }

  // A card denominated in USD cannot authorize a PKR purchase: M05 does not
  // build cross-currency, and guessing a rate here would be inventing a markup
  // nobody specified. See posting-schemes §3e.
  if (request.asset !== card.asset) {
    return decline(
      'wrong_currency',
      `This card can only be used in ${card.asset}.`,
    );
  }

  // --- Locks and channels ----------------------------------------------------

  if (card.merchantLock && card.merchantLock !== request.merchantId) {
    return decline('merchant_locked', 'This card is locked to a different merchant.');
  }

  if (!channelAllowed(controls, request.channel)) {
    return decline('channel_blocked', channelReason(request.channel));
  }

  // Checked after the channel so a blocked-channel card abroad reports the
  // channel, which is the more specific of the two.
  if (request.merchantCountry !== ISSUER_COUNTRY && !controls.international) {
    return decline(
      'international_blocked',
      'International payments are turned off for this card.',
    );
  }

  if (controls.blockedMccs.includes(request.mcc)) {
    return decline('mcc_blocked', 'You have blocked this type of merchant on this card.');
  }

  // --- Limits ----------------------------------------------------------------

  // Every applicable limit is checked, not the first match: a card may carry a
  // daily cap, a monthly cap and an MCC cap at once, and passing one says
  // nothing about the others.
  for (const limit of limits) {
    if (limit.mcc !== null && limit.mcc !== request.mcc) continue;
    if (limit.usedMinor + request.amountMinor > limit.capMinor) {
      return decline('limit_exceeded', limitReason(limit));
    }
  }

  return APPROVED;
}

function decline(code: DeclineCode, reason: string): Decision {
  return { approved: false, code, reason };
}

function channelAllowed(controls: ControlFacts, channel: Channel): boolean {
  switch (channel) {
    case 'online':
      return controls.online;
    case 'pos':
      return controls.pos;
    case 'atm':
      return controls.atm;
    case 'contactless':
      return controls.contactless;
  }
}

function channelReason(channel: Channel): string {
  switch (channel) {
    case 'online':
      return 'Online payments are turned off for this card.';
    case 'pos':
      return 'In-store payments are turned off for this card.';
    case 'atm':
      return 'ATM withdrawals are turned off for this card.';
    case 'contactless':
      return 'Contactless payments are turned off for this card.';
  }
}

function limitReason(limit: LimitFact): string {
  const period = limit.window === 'daily' ? 'daily' : 'monthly';
  return limit.mcc === null
    ? `This would go over the ${period} spending limit on this card.`
    : `This would go over the ${period} limit you set for this type of merchant.`;
}

/**
 * A card is valid through the **last day** of its expiry month, which is what
 * the date printed on a card means.
 *
 * Getting this wrong by one month is the classic card bug: comparing
 * `expMonth < now.month` declines a card on the first of its expiry month, when
 * it has a whole month left.
 */
export function isExpired(card: Pick<CardFacts, 'expMonth' | 'expYear'>, now: Date): boolean {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  if (card.expYear !== year) return card.expYear < year;
  return card.expMonth < month;
}
