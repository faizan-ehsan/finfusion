import { createHash } from 'node:crypto';

/**
 * IBAN generation and validation (ISO 13616 / ISO 7064 MOD-97-10).
 *
 * The check digits are computed for real rather than stubbed. It would have
 * been quicker to concatenate `PK00FINF` + a random number, but then every
 * external tool that validates an IBAN — and every reviewer who pastes one into
 * a checker — would immediately see the account numbers are fiction. A sandbox
 * that produces structurally valid identifiers is testable against real client
 * libraries; one that does not is a string generator.
 *
 * Format used for FinFusion accounts (Pakistan, 24 characters):
 *
 *     PK 00 FINF 0000 0000 0000 0000
 *     │  │  │    └── 16-digit account number, derived from the user id
 *     │  │  └────── 4-char institution code
 *     │  └───────── check digits (computed)
 *     └──────────── country
 */

/** ISO 13616 length per country, for the countries this sandbox simulates. */
const IBAN_LENGTHS: Record<string, number> = {
  PK: 24,
  GB: 22,
  DE: 22,
  AE: 23,
  SA: 24,
  FR: 27,
  NL: 18,
};

export const FINFUSION_COUNTRY = 'PK';
export const FINFUSION_INSTITUTION = 'FINF';

/**
 * MOD-97-10 remainder.
 *
 * Computed in chunks rather than with a single BigInt so it works on IBANs of
 * any length without allocating a number that grows with the input — the
 * standard's own recommended approach.
 */
function mod97(input: string): number {
  let remainder = 0;
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    // A-Z become 10-35; digits stay as digits. Anything else is rejected by
    // the caller before reaching here.
    const value =
      code >= 65 && code <= 90 ? String(code - 55) : code >= 48 && code <= 57 ? ch : null;
    if (value === null) return -1;
    remainder = Number(String(remainder) + value) % 97;
  }
  return remainder;
}

/** Normalises for comparison and storage: uppercase, no spaces. */
export function normalizeIban(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

/** Groups into fours for display: `PK36 FINF 0000 0011 2345 6702`. */
export function formatIban(iban: string): string {
  return normalizeIban(iban).replace(/(.{4})/g, '$1 ').trim();
}

export function isValidIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) return false;

  const expected = IBAN_LENGTHS[iban.slice(0, 2)];
  // An unknown country is *not* rejected on length — the check digits still
  // have to hold, and refusing every country this file has not enumerated
  // would make the simulator narrower than the thing it simulates.
  if (expected !== undefined && iban.length !== expected) return false;
  if (iban.length < 15 || iban.length > 34) return false;

  // Move the first four characters to the end, then the remainder must be 1.
  return mod97(iban.slice(4) + iban.slice(0, 4)) === 1;
}

/** Builds a valid IBAN from a country, institution code and account number. */
export function buildIban(country: string, institution: string, account: string): string {
  const body = `${institution}${account}`.toUpperCase();
  const remainder = mod97(`${body}${country}00`);
  if (remainder < 0) throw new Error(`Invalid characters in IBAN body: ${body}`);
  const check = String(98 - remainder).padStart(2, '0');
  return `${country}${check}${body}`;
}

/**
 * The virtual IBAN for a user.
 *
 * Deterministic: the same user always gets the same IBAN, so re-issuing is a
 * no-op rather than a way to end up with two accounts pointing at one person.
 * Derived from a hash of the user id rather than a sequence, because a
 * sequential account number leaks how many users exist.
 */
export function ibanForUser(userId: string): string {
  const digest = createHash('sha256').update(`finfusion:iban:${userId}`).digest('hex');
  // 16 digits from the digest, as decimal.
  const account = (BigInt('0x' + digest.slice(0, 20)) % 10_000_000_000_000_000n)
    .toString()
    .padStart(16, '0');
  return buildIban(FINFUSION_COUNTRY, FINFUSION_INSTITUTION, account);
}

/** True when an IBAN belongs to this platform rather than an outside bank. */
export function isOwnIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  return iban.startsWith(FINFUSION_COUNTRY) && iban.slice(4, 8) === FINFUSION_INSTITUTION;
}
