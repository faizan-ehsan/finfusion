import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { isOwnIban, isValidIban, normalizeIban } from './iban.js';

export type Rail = 'instant' | 'wire';

export interface RailQuote {
  rail: Rail;
  /** Fee in minor units of the transfer asset. */
  feeMinor: bigint;
  /** Seconds until the money is expected to land. */
  etaSeconds: number;
  /** Largest single transfer this rail accepts, in USD cents. */
  maxUsdMinor: bigint;
  label: string;
  description: string;
}

export interface ExternalAccount {
  iban: string;
  /** Account holder name, as the receiving bank reports it. */
  title: string;
  bankName: string;
}

/**
 * Simulated bank rails (M03 §4's `BankRailGateway`).
 *
 * Two rails, modelled on what the roadmap names: a RAAST-style domestic instant
 * rail, and a wire (ACH/SEPA/SWIFT-style) that takes real time and can come
 * back. See ADR-008 for why the simulator is shaped this way.
 *
 * ## Failures are deterministic, not random
 *
 * The obvious way to simulate a returned wire is a random draw. It is also the
 * wrong way: a test that fails one run in twenty is worse than no test, and a
 * demo that returns the examiner's transfer by chance is worse than no demo.
 *
 * Instead the outcome is a function of the beneficiary IBAN, the way payment
 * sandboxes have used magic card numbers for decades. Anyone can produce a
 * return on demand, nobody produces one by accident, and the assertion "this
 * wire is returned" is reproducible forever.
 */
@Injectable()
export class BankRailGateway {
  /**
   * Beneficiary account numbers ending in these digits force an outcome.
   * Documented in the README and surfaced in the API response so a user of the
   * sandbox does not have to read the source to find them.
   */
  static readonly TRIGGERS = {
    /** ...0000 — the rail returns the transfer after processing. */
    RETURN: '0000',
    /** ...9999 — the rail rejects it outright, before processing. */
    FAIL: '9999',
  } as const;

  /** Fee: 0 for instant (a domestic rail the state wants people to use). */
  private static readonly INSTANT_FEE_MINOR = 0n;
  /** Wire: 25 bps, floored at a flat minimum, as correspondent banking works. */
  private static readonly WIRE_FEE_BPS = 25n;
  private static readonly WIRE_FEE_MIN_MINOR = 500n; // 5.00 in a 2-dp asset

  /**
   * Quotes both rails for an amount, so the rail selector can show fee and ETA
   * side by side (M03 §2: "rail selector w/ fee+ETA").
   */
  quote(amountMinor: bigint): RailQuote[] {
    const wireFee = (amountMinor * BankRailGateway.WIRE_FEE_BPS) / 10_000n;
    return [
      {
        rail: 'instant',
        feeMinor: BankRailGateway.INSTANT_FEE_MINOR,
        etaSeconds: this.etaSeconds('instant'),
        maxUsdMinor: this.maxUsdMinor('instant'),
        label: 'Instant (RAAST)',
        description: 'Arrives in seconds. Free. Domestic accounts only.',
      },
      {
        rail: 'wire',
        feeMinor: wireFee > BankRailGateway.WIRE_FEE_MIN_MINOR ? wireFee : BankRailGateway.WIRE_FEE_MIN_MINOR,
        etaSeconds: this.etaSeconds('wire'),
        maxUsdMinor: this.maxUsdMinor('wire'),
        label: 'Wire transfer',
        description: 'Arrives within the hour. Higher limits, and a fee.',
      },
    ];
  }

  feeFor(rail: Rail, amountMinor: bigint): bigint {
    return this.quote(amountMinor).find((q) => q.rail === rail)!.feeMinor;
  }

  /**
   * How long each stage takes, in seconds. Compressed hard from reality — a
   * real wire is hours to days — because a demo nobody waits out proves
   * nothing. Configurable so a load test can set them to zero.
   */
  etaSeconds(rail: Rail): number {
    return rail === 'instant'
      ? Number(process.env.RAIL_INSTANT_ETA_SECONDS ?? 2)
      : Number(process.env.RAIL_WIRE_ETA_SECONDS ?? 12);
  }

  /** Delay before `initiated` becomes `processing`. Instant skips this stage. */
  processingDelaySeconds(rail: Rail): number {
    return rail === 'instant' ? 0 : Number(process.env.RAIL_WIRE_PROCESSING_SECONDS ?? 4);
  }

  /**
   * Per-rail ceiling, in USD cents. Instant rails really do cap per
   * transaction; wires are for the amounts that exceed them.
   */
  maxUsdMinor(rail: Rail): bigint {
    return rail === 'instant'
      ? BigInt(process.env.RAIL_INSTANT_MAX_USD ?? 1_000) * 100n
      : BigInt(process.env.RAIL_WIRE_MAX_USD ?? 100_000) * 100n;
  }

  /**
   * Title fetch (M03 §1: "confirm recipient name before send").
   *
   * For an outside bank the name is derived from the IBAN, so it is **stable** —
   * the same account always reports the same holder. A randomly generated name
   * would defeat the entire purpose: the feature exists so a sender can notice
   * that the account they typed belongs to someone they did not mean.
   *
   * Returns null for a structurally invalid IBAN; the caller decides the status
   * code.
   */
  fetchTitle(rawIban: string): ExternalAccount | null {
    const iban = normalizeIban(rawIban);
    if (!isValidIban(iban)) return null;
    // Own accounts are resolved against the real user, not invented here.
    if (isOwnIban(iban)) return null;

    const digest = createHash('sha256').update(`finfusion:title:${iban}`).digest();
    const first = FIRST_NAMES[digest[0] % FIRST_NAMES.length];
    const last = LAST_NAMES[digest[1] % LAST_NAMES.length];
    const bank = BANKS[digest[2] % BANKS.length];
    return { iban, title: `${first} ${last}`, bankName: bank };
  }

  /**
   * What the rail will do with this transfer.
   *
   * Keyed on the beneficiary account so the outcome is decided before anything
   * is posted, and is the same on every retry.
   */
  outcomeFor(rawIban: string): 'settle' | 'return' | 'fail' {
    const iban = normalizeIban(rawIban);
    if (iban.endsWith(BankRailGateway.TRIGGERS.FAIL)) return 'fail';
    if (iban.endsWith(BankRailGateway.TRIGGERS.RETURN)) return 'return';
    return 'settle';
  }

  /** Human-readable reason recorded on the status history and the event. */
  reasonFor(outcome: 'return' | 'fail'): string {
    return outcome === 'fail'
      ? 'Beneficiary bank rejected the instruction (account closed)'
      : 'Returned by beneficiary bank (account name mismatch)';
  }

  /**
   * The reference the rail would give us. Deterministic per transfer so a
   * reconciliation run can match on it without storing a second identifier.
   */
  externalRef(transferId: string, rail: Rail): string {
    const digest = createHash('sha256').update(`${rail}:${transferId}`).digest('hex');
    return `${rail === 'instant' ? 'RST' : 'WIR'}-${digest.slice(0, 12).toUpperCase()}`;
  }
}

// Deliberately small, ordinary lists — the names exist to be recognisable on a
// confirmation screen, not to be diverse test data.
const FIRST_NAMES = [
  'Ayesha', 'Bilal', 'Fatima', 'Hassan', 'Imran', 'Khadija',
  'Omar', 'Sana', 'Usman', 'Zainab', 'Daniyal', 'Hina',
];
const LAST_NAMES = [
  'Khan', 'Ahmed', 'Malik', 'Sheikh', 'Qureshi', 'Raza',
  'Siddiqui', 'Butt', 'Chaudhry', 'Farooq',
];
const BANKS = [
  'Habib Bank Limited', 'MCB Bank', 'United Bank Limited', 'Meezan Bank',
  'Allied Bank', 'Bank Alfalah', 'Standard Chartered Pakistan',
];
