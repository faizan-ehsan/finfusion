import { createHash } from 'node:crypto';

/**
 * Stable pseudo-user ids for counterparties that are not FinFusion users.
 *
 * `RiskService` reasons about counterparties as user ids — velocity, and the
 * "first payment to this recipient" rule that triggers step-up. A bank account,
 * a biller reference or a mobile operator has no user id, and passing a plain
 * string would fail at the database: `payments.to_user_id` is a `uuid` column.
 *
 * Deriving a v4-shaped UUID from a namespaced key gives those checks something
 * consistent to key on, so paying the same electricity account a second month
 * is recognised as a repeat rather than treated as a stranger.
 *
 * ## Why this lives here rather than beside its first caller
 *
 * M03 wrote this for bank beneficiaries as a private function inside
 * `transfers.service.ts`. Bills need exactly the same thing, and top-ups,
 * donations and remittance recipients will each need it again. Four copies of a
 * hash derivation is the same duplication that moved the chart of accounts into
 * `@finfusion/ledger-kit`: the first time one copy changes its input string, the
 * two stop agreeing and every previously-paid counterparty silently becomes a
 * first-time one — which would demand step-up from people paying a bill they
 * have paid for a year.
 *
 * **The input strings below are load-bearing.** They must never change: every
 * `to_user_id` already written for a bank transfer was derived from
 * `finfusion:beneficiary:<iban>`, and changing the namespace would orphan that
 * history rather than migrate it.
 */
function pseudoUserId(namespace: string, key: string): string {
  const h = createHash('sha256').update(`finfusion:${namespace}:${key}`).digest('hex');
  // Shaped as a v4 UUID (version nibble `4`, variant nibble `8`) so it satisfies
  // `uuid` columns and any validator that checks the form. It is not random and
  // is not meant to be — the whole point is that the same counterparty maps to
  // the same id every time.
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    '4' + h.slice(13, 16),
    '8' + h.slice(17, 20),
    h.slice(20, 32),
  ].join('-');
}

/** An external bank account, keyed by IBAN (M03). */
export function beneficiaryPseudoUserId(iban: string): string {
  return pseudoUserId('beneficiary', iban);
}

/**
 * A billed account, keyed by biller **and** reference.
 *
 * Not the biller alone. "Have you paid Metro Power before?" is the wrong
 * question — paying a new consumer number at a familiar utility is exactly the
 * case worth a step-up, and it is what a compromised account would do. Keying
 * on the pair means the monthly bill you always pay stays frictionless while a
 * reference you have never paid asks you to confirm it is you.
 */
export function billerPseudoUserId(billerId: string, reference: string): string {
  return pseudoUserId('biller', `${billerId}:${reference}`);
}

/**
 * A topped-up phone, keyed by the number rather than the operator.
 *
 * The number is the counterparty — it is what the money reaches, and it is what
 * changes when a top-up is suspicious. Keying on the operator instead would
 * make every Jazz number "somewhere you have topped up before" after the first
 * one, which is the opposite of what the first-time rule is for.
 *
 * Number portability is why the operator is deliberately *not* in the key: the
 * same phone moving between networks must stay the same counterparty, or
 * switching provider would silently demand step-up from somebody topping up
 * their own mother's phone.
 */
export function msisdnPseudoUserId(msisdn: string): string {
  return pseudoUserId('msisdn', msisdn);
}

/**
 * A charitable cause.
 *
 * Keyed on the cause alone: giving to the same charity twice is a repeat, and
 * there is no per-donation account the way a bill has a consumer number.
 */
export function causePseudoUserId(causeId: string): string {
  return pseudoUserId('cause', causeId);
}

/**
 * A remittance recipient who holds no FinFusion account.
 *
 * Keyed on the delivery method *and* the detail, unlike `msisdn` above — and
 * the difference is worth stating, because the two look similar and are not.
 * A phone number is the same phone number whichever operator serves it, so the
 * operator must stay out of that key. Here the string means different things
 * per method: `+923001234567` is a cash-pickup collection number, while the
 * same digits under `wallet` would be an account handle. Hashing them together
 * would make two unrelated recipients into one, and "have you sent here
 * before?" would answer yes about somebody else.
 *
 * Wallet recipients never reach this function — they have a real user id, and
 * the real one is always better than a derived one.
 */
export function remitRecipientId(deliveryAndDetail: string): string {
  return pseudoUserId('remit', deliveryAndDetail);
}
