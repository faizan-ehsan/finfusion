import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

/** The nine categories M04 §Outputs names. */
export type BillerCategory =
  | 'electricity'
  | 'gas'
  | 'water'
  | 'telecom'
  | 'internet'
  | 'tv'
  | 'education'
  | 'government'
  | 'insurance';

export interface Biller {
  id: string;
  name: string;
  category: BillerCategory;
  /** Human hint shown under the reference field, e.g. "14-digit consumer number". */
  referenceHint: string;
  /** Reference length the simulator accepts. A real biller validates too. */
  referenceLength: number;
  /** Whether this biller charges a late surcharge after the due date. */
  chargesSurcharge: boolean;
}

export interface SimulatedBill {
  billerId: string;
  reference: string;
  /** Customer name as the biller holds it — shown so a wrong digit is visible. */
  customerName: string;
  /** Billing period, e.g. `2026-08`. */
  period: string;
  amountMinor: bigint;
  surchargeMinor: bigint;
  dueDate: Date;
  alreadyPaid: boolean;
}

export class BillerNotFoundError extends Error {}
export class BillerOutageError extends Error {}

/**
 * Simulated billers (M04 §4's `BillerGateway`).
 *
 * ## The same reference always produces the same bill
 *
 * P04 §Backend asks for "deterministic bills per reference", and the reason is
 * the same one that shaped `BankRailGateway`: a demo or a test that produces a
 * different number each run cannot be asserted on. Every field here is derived
 * from a hash of `(billerId, reference, period)`, so a given consumer number has
 * one bill this month, the same one on every machine, forever.
 *
 * That also makes the simulator *usable*. A person demonstrating the product can
 * write their reference number on a slide and know what will appear.
 *
 * ## Outcomes are triggered, never random
 *
 * Following the rail gateway's magic-suffix convention, which payment sandboxes
 * have used for decades: anyone can produce an overdue bill on demand, nobody
 * produces one by accident, and "this bill is already paid" stays reproducible.
 *
 * ## Amounts are per-category, because a wrong-looking bill teaches nothing
 *
 * A 40,000 electricity bill next to a 40 mobile top-up is what the product
 * actually looks like. Ranges below are in minor units of a 2-dp asset and were
 * chosen to sit where a Pakistani household bill sits, since that is the market
 * the roadmap describes.
 */
@Injectable()
export class BillerGateway {
  /**
   * Reference suffixes that force an outcome.
   *
   * Surfaced through `GET /billers` so a sandbox user does not have to read the
   * source, exactly as the rail gateway surfaces its own.
   */
  static readonly TRIGGERS = {
    /** ...0000 — the biller reports it already settled. */
    ALREADY_PAID: '0000',
    /** ...9999 — no such consumer number. */
    NOT_FOUND: '9999',
    /** ...8888 — past due, carries a surcharge. */
    OVERDUE: '8888',
    /** ...7777 — the biller is unreachable. Drives the outage path. */
    OUTAGE: '7777',
  } as const;

  /**
   * `[min, max]` in minor units. Deliberately wide: two consumers of the same
   * utility should not get suspiciously similar bills.
   */
  private static readonly RANGES: Record<BillerCategory, [bigint, bigint]> = {
    electricity: [180_00n, 4_500_00n],
    gas: [90_00n, 1_800_00n],
    water: [40_00n, 400_00n],
    telecom: [15_00n, 350_00n],
    internet: [200_00n, 900_00n],
    tv: [70_00n, 300_00n],
    education: [2_500_00n, 45_000_00n],
    government: [50_00n, 12_000_00n],
    insurance: [400_00n, 9_000_00n],
  };

  /** Late surcharge, applied by billers that charge one. 10%, capped. */
  private static readonly SURCHARGE_BPS = 1_000n;
  private static readonly SURCHARGE_CAP_MINOR = 1_500_00n;

  /**
   * The seeded catalogue.
   *
   * Names are plausible-but-invented rather than real companies: this is a
   * sandbox that simulates outages and overdue bills, and attaching that
   * behaviour to a named real utility would be misleading in a way that costs
   * nothing to avoid.
   */
  private static readonly BILLERS: readonly Biller[] = [
    { id: 'metro-power', name: 'Metro Power', category: 'electricity', referenceHint: '14-digit consumer number', referenceLength: 14, chargesSurcharge: true },
    { id: 'northern-electric', name: 'Northern Electric', category: 'electricity', referenceHint: '13-digit reference', referenceLength: 13, chargesSurcharge: true },
    { id: 'city-gas', name: 'City Gas', category: 'gas', referenceHint: '11-digit consumer number', referenceLength: 11, chargesSurcharge: true },
    { id: 'metro-water', name: 'Metro Water Board', category: 'water', referenceHint: '10-digit account number', referenceLength: 10, chargesSurcharge: false },
    { id: 'zamzam-mobile', name: 'ZamZam Mobile', category: 'telecom', referenceHint: 'Mobile number without leading zero', referenceLength: 10, chargesSurcharge: false },
    { id: 'orbit-telecom', name: 'Orbit Telecom', category: 'telecom', referenceHint: '11-digit account number', referenceLength: 11, chargesSurcharge: false },
    { id: 'fibrelink', name: 'FibreLink Broadband', category: 'internet', referenceHint: '9-digit customer id', referenceLength: 9, chargesSurcharge: true },
    { id: 'skyview-tv', name: 'SkyView TV', category: 'tv', referenceHint: '10-digit smartcard number', referenceLength: 10, chargesSurcharge: false },
    { id: 'crescent-university', name: 'Crescent University', category: 'education', referenceHint: 'Student roll number', referenceLength: 8, chargesSurcharge: true },
    { id: 'city-schools', name: 'City Schools Network', category: 'education', referenceHint: '10-digit challan number', referenceLength: 10, chargesSurcharge: true },
    { id: 'excise-authority', name: 'Excise & Taxation', category: 'government', referenceHint: 'Vehicle registration or PSID', referenceLength: 12, chargesSurcharge: true },
    { id: 'passport-office', name: 'Passport Office', category: 'government', referenceHint: '16-digit PSID', referenceLength: 16, chargesSurcharge: false },
    { id: 'shield-insurance', name: 'Shield Insurance', category: 'insurance', referenceHint: '12-digit policy number', referenceLength: 12, chargesSurcharge: true },
  ];

  list(): readonly Biller[] {
    return BillerGateway.BILLERS;
  }

  find(billerId: string): Biller | undefined {
    return BillerGateway.BILLERS.find((b) => b.id === billerId);
  }

  /** The trigger suffixes, for the API to publish rather than hide. */
  triggers(): Record<string, string> {
    return {
      [BillerGateway.TRIGGERS.ALREADY_PAID]: 'Biller reports the bill is already paid',
      [BillerGateway.TRIGGERS.NOT_FOUND]: 'No such consumer number',
      [BillerGateway.TRIGGERS.OVERDUE]: 'Bill is past due and carries a surcharge',
      [BillerGateway.TRIGGERS.OUTAGE]: 'Biller is unreachable',
    };
  }

  /**
   * Look up a bill.
   *
   * `now` is injected rather than read from the clock so tests can sit either
   * side of a due date without sleeping — the same reason the scheduler takes
   * one. A simulator that can only be tested in real time is a simulator nobody
   * tests near its boundaries.
   */
  fetch(billerId: string, reference: string, now = new Date()): SimulatedBill {
    const biller = this.find(billerId);
    if (!biller) throw new BillerNotFoundError(`Unknown biller: ${billerId}`);

    const ref = reference.trim();
    if (ref.endsWith(BillerGateway.TRIGGERS.OUTAGE)) {
      throw new BillerOutageError(`${biller.name} is not responding. Try again shortly.`);
    }
    if (ref.endsWith(BillerGateway.TRIGGERS.NOT_FOUND)) {
      throw new BillerNotFoundError(`${biller.name} has no record of ${ref}.`);
    }

    const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const seed = this.digest(`${biller.id}:${ref}:${period}`);

    const [min, max] = BillerGateway.RANGES[biller.category];
    const amountMinor = min + (seed % (max - min + 1n));

    const overdue = ref.endsWith(BillerGateway.TRIGGERS.OVERDUE);
    // Due on a day-of-month derived from the reference, so different consumers
    // of the same utility are billed on different days, as they really are.
    const dueDay = Number(seed % 28n) + 1;
    const dueDate = overdue
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, dueDay))
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), dueDay));

    // Surcharge only where the biller charges one *and* the date has passed.
    // Both conditions matter: a water bill stays flat, and a bill that is merely
    // overdue at a biller with no late fee must not sprout one.
    const past = dueDate.getTime() < now.getTime();
    const surchargeMinor =
      biller.chargesSurcharge && past ? this.surchargeOn(amountMinor) : 0n;

    return {
      billerId: biller.id,
      reference: ref,
      customerName: this.nameFor(seed),
      period,
      amountMinor,
      surchargeMinor,
      dueDate,
      alreadyPaid: ref.endsWith(BillerGateway.TRIGGERS.ALREADY_PAID),
    };
  }

  /** What the user actually pays: the bill plus any surcharge. */
  totalMinor(bill: SimulatedBill): bigint {
    return bill.amountMinor + bill.surchargeMinor;
  }

  private surchargeOn(amountMinor: bigint): bigint {
    const pct = (amountMinor * BillerGateway.SURCHARGE_BPS) / 10_000n;
    return pct > BillerGateway.SURCHARGE_CAP_MINOR ? BillerGateway.SURCHARGE_CAP_MINOR : pct;
  }

  /**
   * A stable 64-bit-ish integer from a string.
   *
   * SHA-256 rather than a hand-rolled hash so the distribution is even across
   * references that differ by one digit — consecutive consumer numbers should
   * not produce consecutive amounts, which is exactly what a naive sum does.
   */
  private digest(input: string): bigint {
    return BigInt(`0x${createHash('sha256').update(input).digest('hex').slice(0, 15)}`);
  }

  private static readonly FIRST = ['Ayesha', 'Bilal', 'Fatima', 'Hassan', 'Imran', 'Sana', 'Usman', 'Zara', 'Omar', 'Hina'];
  private static readonly LAST = ['Khan', 'Ahmed', 'Malik', 'Raza', 'Qureshi', 'Iqbal', 'Siddiqui', 'Baig'];

  private nameFor(seed: bigint): string {
    const f = BillerGateway.FIRST[Number(seed % BigInt(BillerGateway.FIRST.length))];
    const l = BillerGateway.LAST[Number((seed / 10n) % BigInt(BillerGateway.LAST.length))];
    return `${f} ${l}`;
  }
}
