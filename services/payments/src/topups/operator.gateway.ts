import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

export type OperatorKind = 'mobile' | 'data';

export interface Operator {
  id: string;
  name: string;
  /** ISO-3166 alpha-2. Anything other than the home country is international. */
  country: string;
  /** E.164 country calling code, without the `+`. */
  dialCode: string;
  /**
   * National prefixes this operator owns, without the leading zero.
   * Detection is prefix-longest-match, which is how real number portability
   * lookups behave before a proper HLR query.
   */
  prefixes: string[];
  /** Smallest and largest plain balance top-up, in minor units. */
  minMinor: bigint;
  maxMinor: bigint;
}

export interface Bundle {
  id: string;
  operatorId: string;
  name: string;
  kind: 'data' | 'calls' | 'sms' | 'hybrid';
  priceMinor: bigint;
  /** Human summary — "12 GB + 300 mins", already localised upstream. */
  summary: string;
  validityDays: number;
}

export interface Cause {
  id: string;
  name: string;
  category: 'health' | 'education' | 'food' | 'shelter' | 'water' | 'emergency';
  blurb: string;
  /** Suggested amounts in minor units, so the UI need not invent them. */
  suggestedMinor: bigint[];
}

export class OperatorNotFoundError extends Error {}
export class OperatorOutageError extends Error {}
export class MsisdnInvalidError extends Error {}

/** The home market. Numbers outside it are international top-ups. */
const HOME_COUNTRY = 'PK';

/**
 * Simulated mobile operators, bundles and charitable causes (M04 §4 "topups:
 * operator catalog + bundles + international top-up; donations & vouchers").
 *
 * ## Same three rules as `BillerGateway`, for the same three reasons
 *
 * **Deterministic.** Nothing here is random. A given number always resolves to
 * the same operator and a given bundle always costs the same, so a demo can be
 * rehearsed and a test can assert an amount.
 *
 * **Triggered, never accidental.** Failure paths are reached by magic suffixes,
 * so anybody can produce an operator outage on demand and nobody produces one
 * by accident.
 *
 * **A catalogue in code, not a table.** The same argument the bills migration
 * records: a table that could drift from the generator would offer bundles the
 * generator does not price. M13's admin screen edits this through the gateway.
 *
 * ## Why detection is prefix-based rather than a lookup table of numbers
 *
 * Screen 39 asks the UI to "detect operator" from the number the user typed.
 * Real networks answer that with an HLR query that accounts for number
 * portability; the honest simulation of *not having* that is a longest-prefix
 * match on the ranges each operator was allocated, which is exactly what
 * everyone falls back to. It is right often enough to be useful and wrong in
 * the same way the real fallback is, so the UI has to let the user override —
 * and because the gateway returns a confidence flag, it can.
 */
@Injectable()
export class OperatorGateway {
  /** Suffixes on the national number that force an outcome. */
  static readonly TRIGGERS = {
    /** ...9999 — the network rejects the number. */
    UNKNOWN_SUBSCRIBER: '9999',
    /** ...7777 — the operator's platform is unreachable. */
    OUTAGE: '7777',
  } as const;

  private static readonly OPERATORS: readonly Operator[] = [
    { id: 'jazz', name: 'Jazz', country: 'PK', dialCode: '92', prefixes: ['300', '301', '302', '303', '304', '305', '306', '307', '308', '309'], minMinor: 1_00n, maxMinor: 500_00n },
    { id: 'zong', name: 'Zong', country: 'PK', dialCode: '92', prefixes: ['310', '311', '312', '313', '314', '315', '316', '317', '318', '319'], minMinor: 1_00n, maxMinor: 500_00n },
    { id: 'telenor-pk', name: 'Telenor', country: 'PK', dialCode: '92', prefixes: ['340', '341', '342', '343', '344', '345', '346', '347', '348', '349'], minMinor: 1_00n, maxMinor: 500_00n },
    { id: 'ufone', name: 'Ufone', country: 'PK', dialCode: '92', prefixes: ['330', '331', '332', '333', '334', '335', '336', '337'], minMinor: 1_00n, maxMinor: 500_00n },
    { id: 'scom', name: 'SCO Mobile', country: 'PK', dialCode: '92', prefixes: ['355'], minMinor: 1_00n, maxMinor: 200_00n },
    // International. Kept deliberately few and obviously foreign: the point is
    // to exercise the international path and its higher floor, not to model the
    // world's mobile market.
    { id: 'etisalat-ae', name: 'Etisalat', country: 'AE', dialCode: '971', prefixes: ['50', '54', '56'], minMinor: 5_00n, maxMinor: 1_000_00n },
    { id: 'stc-sa', name: 'STC', country: 'SA', dialCode: '966', prefixes: ['50', '53', '55'], minMinor: 5_00n, maxMinor: 1_000_00n },
    { id: 'vodafone-uk', name: 'Vodafone', country: 'GB', dialCode: '44', prefixes: ['77', '78', '79'], minMinor: 5_00n, maxMinor: 1_000_00n },
  ];

  private static readonly BUNDLES: readonly Bundle[] = [
    { id: 'jazz-daily-data', operatorId: 'jazz', name: 'Daily Data', kind: 'data', priceMinor: 1_50n, summary: '1.5 GB for 24 hours', validityDays: 1 },
    { id: 'jazz-weekly-hybrid', operatorId: 'jazz', name: 'Weekly All-in-One', kind: 'hybrid', priceMinor: 3_50n, summary: '6 GB + 300 mins + 500 SMS', validityDays: 7 },
    { id: 'jazz-monthly-data', operatorId: 'jazz', name: 'Monthly Data', kind: 'data', priceMinor: 12_00n, summary: '25 GB, 30 days', validityDays: 30 },
    { id: 'zong-weekly-data', operatorId: 'zong', name: 'Weekly Data', kind: 'data', priceMinor: 3_00n, summary: '8 GB, 7 days', validityDays: 7 },
    { id: 'zong-monthly-hybrid', operatorId: 'zong', name: 'Super Monthly', kind: 'hybrid', priceMinor: 15_00n, summary: '30 GB + 1000 mins', validityDays: 30 },
    { id: 'telenor-calls', operatorId: 'telenor-pk', name: 'Talk Weekly', kind: 'calls', priceMinor: 2_50n, summary: '500 on-net mins', validityDays: 7 },
    { id: 'telenor-monthly-data', operatorId: 'telenor-pk', name: 'Monthly Internet', kind: 'data', priceMinor: 11_00n, summary: '20 GB, 30 days', validityDays: 30 },
    { id: 'ufone-sms', operatorId: 'ufone', name: 'SMS Bucket', kind: 'sms', priceMinor: 1_00n, summary: '1500 SMS, 7 days', validityDays: 7 },
    { id: 'ufone-monthly-hybrid', operatorId: 'ufone', name: 'Super Card', kind: 'hybrid', priceMinor: 14_00n, summary: '15 GB + 800 mins', validityDays: 30 },
    { id: 'etisalat-visitor', operatorId: 'etisalat-ae', name: 'Visitor Data', kind: 'data', priceMinor: 25_00n, summary: '10 GB, 14 days', validityDays: 14 },
    { id: 'vodafone-roam', operatorId: 'vodafone-uk', name: 'Roaming Pack', kind: 'data', priceMinor: 30_00n, summary: '12 GB in 40 countries', validityDays: 30 },
  ];

  private static readonly CAUSES: readonly Cause[] = [
    { id: 'clean-water', name: 'Clean Water Fund', category: 'water', blurb: 'Hand pumps and filtration for villages without a safe supply.', suggestedMinor: [5_00n, 20_00n, 50_00n] },
    { id: 'school-meals', name: 'School Meals', category: 'food', blurb: 'One hot meal a day, so attendance is not a choice between eating and learning.', suggestedMinor: [3_00n, 10_00n, 30_00n] },
    { id: 'girls-education', name: 'Girls in School', category: 'education', blurb: 'Fees, books and transport for girls at risk of dropping out.', suggestedMinor: [10_00n, 25_00n, 100_00n] },
    { id: 'mobile-clinics', name: 'Mobile Health Clinics', category: 'health', blurb: 'Doctors and medicine reaching settlements with no clinic within a day.', suggestedMinor: [10_00n, 40_00n, 120_00n] },
    { id: 'winter-shelter', name: 'Winter Shelter', category: 'shelter', blurb: 'Blankets, heating and temporary housing through the cold months.', suggestedMinor: [8_00n, 25_00n, 75_00n] },
    { id: 'flood-relief', name: 'Flood Emergency Relief', category: 'emergency', blurb: 'Immediate food, water and shelter where flooding has displaced families.', suggestedMinor: [15_00n, 50_00n, 200_00n] },
  ];

  /** Face values a voucher may be bought at. A free-text amount is refused. */
  static readonly VOUCHER_DENOMINATIONS: readonly bigint[] = [5_00n, 10_00n, 25_00n, 50_00n, 100_00n];

  operators(country?: string): readonly Operator[] {
    const all = OperatorGateway.OPERATORS;
    return country ? all.filter((o) => o.country === country.toUpperCase()) : all;
  }

  findOperator(id: string): Operator | undefined {
    return OperatorGateway.OPERATORS.find((o) => o.id === id);
  }

  bundles(operatorId?: string, kind?: string): readonly Bundle[] {
    let all = OperatorGateway.BUNDLES;
    if (operatorId) all = all.filter((b) => b.operatorId === operatorId);
    if (kind) all = all.filter((b) => b.kind === kind);
    return all;
  }

  findBundle(id: string): Bundle | undefined {
    return OperatorGateway.BUNDLES.find((b) => b.id === id);
  }

  causes(category?: string): readonly Cause[] {
    return category
      ? OperatorGateway.CAUSES.filter((c) => c.category === category)
      : OperatorGateway.CAUSES;
  }

  findCause(id: string): Cause | undefined {
    return OperatorGateway.CAUSES.find((c) => c.id === id);
  }

  triggers(): Record<string, string> {
    return {
      [OperatorGateway.TRIGGERS.UNKNOWN_SUBSCRIBER]: 'The network does not recognise this number',
      [OperatorGateway.TRIGGERS.OUTAGE]: "The operator's platform is unreachable",
    };
  }

  /**
   * Normalises anything a person might type into E.164 without the `+`.
   *
   * Accepts `03001234567`, `+92 300 1234567`, `92-300-1234567` and
   * `0092 3001234567`, because all four are what people actually write, and a
   * top-up that fails on a space is a top-up nobody completes.
   *
   * A bare national number with a leading zero is assumed to be the home
   * country. That assumption is stated rather than hidden: it is what every
   * local app does, and the alternative — refusing anything without a country
   * code — would reject the most common input there is.
   */
  normalise(raw: string, homeDialCode = '92'): string {
    let s = (raw ?? '').replace(/[\s()\-.]/g, '');
    if (s.startsWith('+')) s = s.slice(1);
    else if (s.startsWith('00')) s = s.slice(2);
    else if (s.startsWith('0')) s = homeDialCode + s.slice(1);

    if (!/^\d{7,15}$/.test(s)) {
      throw new MsisdnInvalidError('That does not look like a mobile number.');
    }
    return s;
  }

  /**
   * Which operator a number belongs to.
   *
   * Longest-prefix wins, so `355…` resolves to SCO Mobile rather than to
   * whichever operator owns `35`. `confident` is false when nothing matched and
   * the country's largest operator is being guessed, so the UI can show the
   * picker open rather than pretending to know.
   */
  detect(msisdn: string): { operator: Operator | null; confident: boolean; national: string } {
    const e164 = this.normalise(msisdn);

    const byLongestDial = [...OperatorGateway.OPERATORS]
      .map((o) => o.dialCode)
      .filter((d) => e164.startsWith(d))
      .sort((a, b) => b.length - a.length)[0];

    if (!byLongestDial) return { operator: null, confident: false, national: e164 };

    const national = e164.slice(byLongestDial.length);
    const candidates = OperatorGateway.OPERATORS.filter((o) => o.dialCode === byLongestDial);

    let best: Operator | null = null;
    let bestLen = -1;
    for (const o of candidates) {
      for (const p of o.prefixes) {
        if (national.startsWith(p) && p.length > bestLen) {
          best = o;
          bestLen = p.length;
        }
      }
    }

    if (best) return { operator: best, confident: true, national };
    // Nothing matched: offer the first operator in that country as a starting
    // point, flagged as a guess.
    return { operator: candidates[0] ?? null, confident: false, national };
  }

  /** True when the number is outside the home market — a different price floor. */
  isInternational(msisdn: string): boolean {
    const { operator } = this.detect(msisdn);
    return operator ? operator.country !== HOME_COUNTRY : false;
  }

  /**
   * Checks a top-up before any money moves.
   *
   * Throws rather than returning a flag, so a caller cannot forget to look:
   * the failure modes here are "wrong number" and "network down", and both
   * must stop the payment rather than colour a field red after it.
   */
  assertTopupPossible(operator: Operator, msisdn: string, amountMinor: bigint): void {
    const { national } = this.detect(msisdn);

    if (national.endsWith(OperatorGateway.TRIGGERS.OUTAGE)) {
      throw new OperatorOutageError(`${operator.name} is not accepting top-ups right now.`);
    }
    if (national.endsWith(OperatorGateway.TRIGGERS.UNKNOWN_SUBSCRIBER)) {
      throw new OperatorNotFoundError(`${operator.name} has no subscriber on that number.`);
    }
    if (amountMinor < operator.minMinor || amountMinor > operator.maxMinor) {
      throw new MsisdnInvalidError(
        `${operator.name} accepts top-ups between ` +
          `${fmt(operator.minMinor)} and ${fmt(operator.maxMinor)}.`,
      );
    }
  }

  /**
   * A stable, opaque reference the "operator" would have returned.
   *
   * Derived from the top-up id so it is reproducible on every machine, and
   * looks like the receipt number a person would be asked to quote.
   */
  operatorReference(topupId: string): string {
    return (
      'TX' + createHash('sha256').update(`topup:${topupId}`).digest('hex').slice(0, 10).toUpperCase()
    );
  }
}

function fmt(minor: bigint): string {
  return (Number(minor) / 100).toFixed(2);
}
