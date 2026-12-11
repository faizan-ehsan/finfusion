import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

export type DeliveryMethod = 'wallet' | 'bank' | 'cash_pickup';

export interface DeliveryOption {
  method: DeliveryMethod;
  /** Flat fee in send-currency minor units, on top of the percentage. */
  flatFeeMinor: bigint;
  /** Percentage fee in basis points of the send amount. */
  feeBps: number;
  /** Typical delivery time. Wallet is minutes; a bank wire is not. */
  estimatedMinutes: number;
  /** Corridor-specific stage names for the tracking timeline (screen 44). */
  stages: readonly string[];
  enabled: boolean;
}

export interface Corridor {
  id: string;
  sendCountry: string;
  receiveCountry: string;
  sendAsset: string;
  receiveAsset: string;
  /**
   * Our margin on the mid rate, in basis points.
   *
   * Held separately from the fee because they are different things and the
   * whole point of "Wise-style transparency" (P04 §Outputs) is that a user can
   * see both. A provider that hides its margin inside the rate is exactly what
   * that phrase is a reaction to.
   */
  spreadBps: number;
  minSendMinor: bigint;
  maxSendMinor: bigint;
  delivery: readonly DeliveryOption[];
}

export class CorridorNotFoundError extends Error {}
export class CorridorClosedError extends Error {}

/**
 * Simulated remittance corridors, quotes and delivery adapters
 * (M04 §4 "transfers-international + RemittanceGateway", screens 43–44).
 *
 * ## Corridors are code, not a table — again, and for the third time deliberately
 *
 * P04 §Data lists `corridors` among the Postgres tables and asks to "seed
 * billers + corridors + categories". Billers were made code in 0008 with the
 * reason recorded there: a catalogue that can drift from the generator offers
 * things the generator cannot price. That applies exactly here — a corridor row
 * for PK→BD with no quote logic behind it is a route the engine would offer and
 * then fail to quote.
 *
 * What *is* a table is everything with a lifecycle: quotes expire, remittances
 * move through states. Those are in 0015.
 *
 * ## Rates come from the money service, spread comes from here
 *
 * The gateway never invents an FX rate. M02 owns valuation and the mid rate;
 * this class owns the corridor's *margin* on it. Keeping them apart is what
 * lets a quote show "mid rate 278.50, our rate 276.41" — which is the
 * transparency the roadmap asks for and is impossible if one number is baked.
 *
 * ## Triggers, as everywhere else in M04
 *
 * Deterministic and reachable on demand, never accidental. Here they hang off
 * the *recipient name*, because that is what a real sanctions or fraud screen
 * keys on and it keeps the trigger visible in the request a person made.
 */
@Injectable()
export class RemittanceGateway {
  /** Recipient names that force an outcome. Case-insensitive, substring. */
  static readonly TRIGGERS = {
    /** Held for review — needs an operator to release or reject it. */
    COMPLIANCE: 'REVIEW',
    /** The corridor partner rejects it; the sender is refunded in full. */
    REJECT: 'REJECT',
    /** The partner is unreachable; the transfer retries rather than failing. */
    OUTAGE: 'DELAY',
  } as const;

  /**
   * Send amounts at or above this (in USD minor units) always take a compliance
   * hold, whatever the recipient is called.
   *
   * A threshold rather than only a name trigger because that is how the real
   * control works — reporting obligations key on value, not on who is being
   * paid — and because it makes the hold reachable in a demo without naming
   * somebody "REVIEW".
   */
  static readonly COMPLIANCE_THRESHOLD_USD_MINOR = 1_000_00n;

  private static readonly CORRIDORS: readonly Corridor[] = [
    {
      id: 'GB-PK',
      sendCountry: 'GB',
      receiveCountry: 'PK',
      sendAsset: 'GBP',
      receiveAsset: 'PKR',
      spreadBps: 75,
      minSendMinor: 5_00n,
      maxSendMinor: 5_000_00n,
      delivery: [
        { method: 'wallet', flatFeeMinor: 99n, feeBps: 30, estimatedMinutes: 5, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Credited to wallet'] },
        { method: 'bank', flatFeeMinor: 1_99n, feeBps: 45, estimatedMinutes: 1_440, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'With the receiving bank', 'Paid out'] },
        { method: 'cash_pickup', flatFeeMinor: 2_99n, feeBps: 60, estimatedMinutes: 120, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Ready for collection'] },
      ],
    },
    {
      id: 'US-PK',
      sendCountry: 'US',
      receiveCountry: 'PK',
      sendAsset: 'USD',
      receiveAsset: 'PKR',
      spreadBps: 80,
      minSendMinor: 5_00n,
      maxSendMinor: 10_000_00n,
      delivery: [
        { method: 'wallet', flatFeeMinor: 1_00n, feeBps: 35, estimatedMinutes: 5, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Credited to wallet'] },
        { method: 'bank', flatFeeMinor: 2_50n, feeBps: 50, estimatedMinutes: 1_440, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'With the receiving bank', 'Paid out'] },
        { method: 'cash_pickup', flatFeeMinor: 3_50n, feeBps: 65, estimatedMinutes: 180, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Ready for collection'] },
      ],
    },
    {
      id: 'AE-PK',
      sendCountry: 'AE',
      receiveCountry: 'PK',
      sendAsset: 'AED',
      receiveAsset: 'PKR',
      spreadBps: 60,
      minSendMinor: 20_00n,
      maxSendMinor: 30_000_00n,
      delivery: [
        { method: 'wallet', flatFeeMinor: 3_00n, feeBps: 25, estimatedMinutes: 10, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Credited to wallet'] },
        { method: 'cash_pickup', flatFeeMinor: 8_00n, feeBps: 40, estimatedMinutes: 90, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Ready for collection'] },
        // Deliberately unavailable, so the UI has a real disabled option to
        // render rather than a hypothetical one.
        { method: 'bank', flatFeeMinor: 5_00n, feeBps: 55, estimatedMinutes: 2_880, enabled: false,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'With the receiving bank', 'Paid out'] },
      ],
    },
    {
      id: 'US-IN',
      sendCountry: 'US',
      receiveCountry: 'IN',
      sendAsset: 'USD',
      receiveAsset: 'INR',
      spreadBps: 55,
      minSendMinor: 5_00n,
      maxSendMinor: 10_000_00n,
      delivery: [
        { method: 'wallet', flatFeeMinor: 99n, feeBps: 25, estimatedMinutes: 5, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Credited to wallet'] },
        { method: 'bank', flatFeeMinor: 1_99n, feeBps: 40, estimatedMinutes: 720, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'With the receiving bank', 'Paid out'] },
      ],
    },
    {
      id: 'GB-NG',
      sendCountry: 'GB',
      receiveCountry: 'NG',
      sendAsset: 'GBP',
      receiveAsset: 'NGN',
      spreadBps: 120,
      minSendMinor: 10_00n,
      maxSendMinor: 3_000_00n,
      delivery: [
        { method: 'bank', flatFeeMinor: 2_99n, feeBps: 70, estimatedMinutes: 1_440, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'With the receiving bank', 'Paid out'] },
        { method: 'cash_pickup', flatFeeMinor: 3_99n, feeBps: 85, estimatedMinutes: 240, enabled: true,
          stages: ['Funded', 'Compliance checks', 'Sent to partner', 'Ready for collection'] },
      ],
    },
  ];

  corridors(sendAsset?: string, receiveCountry?: string): readonly Corridor[] {
    let all = RemittanceGateway.CORRIDORS;
    if (sendAsset) all = all.filter((c) => c.sendAsset === sendAsset.toUpperCase());
    if (receiveCountry) all = all.filter((c) => c.receiveCountry === receiveCountry.toUpperCase());
    return all;
  }

  find(id: string): Corridor | undefined {
    return RemittanceGateway.CORRIDORS.find((c) => c.id === id.toUpperCase());
  }

  /** Resolves a corridor from the pair a user actually picks in the UI. */
  findByPair(sendAsset: string, receiveCountry: string): Corridor | undefined {
    return RemittanceGateway.CORRIDORS.find(
      (c) =>
        c.sendAsset === sendAsset.toUpperCase() &&
        c.receiveCountry === receiveCountry.toUpperCase(),
    );
  }

  option(corridor: Corridor, method: DeliveryMethod): DeliveryOption | undefined {
    return corridor.delivery.find((d) => d.method === method);
  }

  triggers(): Record<string, string> {
    return {
      [RemittanceGateway.TRIGGERS.COMPLIANCE]:
        'Recipient name containing this is held for compliance review',
      [RemittanceGateway.TRIGGERS.REJECT]:
        'The corridor partner rejects it and the sender is refunded in full',
      [RemittanceGateway.TRIGGERS.OUTAGE]:
        'The partner is unreachable; the transfer retries rather than failing',
    };
  }

  /**
   * The fee for one delivery option: a flat charge plus a percentage.
   *
   * Both, because that is what corridors actually charge and because a single
   * percentage makes small transfers free to send — which is where the cost
   * per transfer is highest.
   */
  feeMinor(option: DeliveryOption, sendMinor: bigint): bigint {
    return option.flatFeeMinor + (sendMinor * BigInt(option.feeBps)) / 10_000n;
  }

  /**
   * Our rate, given the market mid rate.
   *
   * `midMinorPerUnit` is what one *major* unit of the send asset is worth in
   * minor units of the receive asset — the shape M02's FX endpoint answers in.
   * Integer arithmetic throughout: a rate that goes through a float is a rate
   * that disagrees with itself at the fourth decimal, and ADR-006 exists to
   * stop exactly that.
   */
  rateMinor(corridor: Corridor, midMinorPerUnit: bigint): bigint {
    return (midMinorPerUnit * BigInt(10_000 - corridor.spreadBps)) / 10_000n;
  }

  /** What lands with the recipient: (send − fee) converted at our rate. */
  receiveMinor(sendMinor: bigint, feeMinor: bigint, rateMinor: bigint, sendScale: number): bigint {
    const net = sendMinor - feeMinor;
    if (net <= 0n) return 0n;
    return (net * rateMinor) / 10n ** BigInt(sendScale);
  }

  /**
   * Whether this transfer stops for review before it moves.
   *
   * Two independent reasons, and both are reported so the operator screen can
   * say which fired: value at or above the threshold, and a name the screen
   * flags. A hold is not a failure — it is the one state that needs a human,
   * which is why `compliance_hold` is a first-class status rather than a flavour
   * of `processing` (P4.1's contract comment).
   */
  complianceHold(recipientName: string, usdMinor: bigint): string | null {
    const name = (recipientName ?? '').toUpperCase();
    if (name.includes(RemittanceGateway.TRIGGERS.COMPLIANCE)) {
      return 'The recipient name matched a screening list and needs manual review.';
    }
    if (usdMinor >= RemittanceGateway.COMPLIANCE_THRESHOLD_USD_MINOR) {
      return 'Transfers of this size are reviewed before they are sent.';
    }
    return null;
  }

  /** Whether the partner refuses this outright. Terminal; sender is refunded. */
  partnerRejects(recipientName: string): boolean {
    return (recipientName ?? '').toUpperCase().includes(RemittanceGateway.TRIGGERS.REJECT);
  }

  /** Whether the partner is unreachable right now. Transient; retry. */
  partnerUnreachable(recipientName: string): boolean {
    return (recipientName ?? '').toUpperCase().includes(RemittanceGateway.TRIGGERS.OUTAGE);
  }

  /**
   * A stable reference the corridor partner would have returned, for a person
   * to quote at a cash-pickup counter or to a support line.
   */
  partnerReference(remittanceId: string): string {
    return (
      'FX' +
      createHash('sha256').update(`remit:${remittanceId}`).digest('hex').slice(0, 10).toUpperCase()
    );
  }
}
