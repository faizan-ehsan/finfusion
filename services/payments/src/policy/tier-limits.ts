/**
 * KYC tier limits (doc 16 §9: "Tiered limits (KYC): enforced everywhere via
 * tier resolver"). M02 §4 left a `limitGroup` on every asset for exactly this.
 *
 * IMPORTANT — these numbers are a project decision, not a quotation. The
 * roadmap mandates *that* tiered limits exist and where they are enforced, but
 * never states the figures, so they are set here to something defensible and
 * kept in one place rather than scattered as magic numbers. They are expressed
 * in USD because a per-asset table across 34 assets would drift within a week;
 * valuation happens once, in the money service, at the mid rate.
 *
 * Shape of the ladder:
 *  - tier0  — email/phone verified only. Small enough to be useless for
 *             laundering, large enough to try the product.
 *  - tier1  — ID document verified.
 *  - tier2  — ID + proof of address + liveness.
 *  - business — verified entity; higher ceilings, same machinery.
 */
export type Tier = 'tier0' | 'tier1' | 'tier2' | 'business';

export interface TierLimits {
  /** Largest single send, in USD cents. */
  perTransactionUsdMinor: bigint;
  /** Total sent in a rolling 24 hours, in USD cents. */
  dailyUsdMinor: bigint;
  /** Total sent in a rolling 30 days, in USD cents. */
  monthlyUsdMinor: bigint;
}

const usd = (major: number): bigint => BigInt(Math.round(major * 100));

const LIMITS: Record<Tier, TierLimits> = {
  tier0: {
    perTransactionUsdMinor: usd(200),
    dailyUsdMinor: usd(500),
    monthlyUsdMinor: usd(2_000),
  },
  tier1: {
    perTransactionUsdMinor: usd(2_500),
    dailyUsdMinor: usd(10_000),
    monthlyUsdMinor: usd(50_000),
  },
  tier2: {
    perTransactionUsdMinor: usd(25_000),
    dailyUsdMinor: usd(100_000),
    monthlyUsdMinor: usd(500_000),
  },
  business: {
    perTransactionUsdMinor: usd(100_000),
    dailyUsdMinor: usd(500_000),
    monthlyUsdMinor: usd(2_000_000),
  },
};

export const ALL_TIERS: readonly Tier[] = ['tier0', 'tier1', 'tier2', 'business'];

/**
 * Resolves a tier claim to its limits.
 *
 * An unrecognised or missing tier resolves to `tier0`, never to "unlimited":
 * if a token ever ships a tier this build does not know about, the safe reading
 * is the most restrictive one, not the most permissive.
 */
export function limitsFor(tier: string | undefined): TierLimits {
  const known = (ALL_TIERS as readonly string[]).includes(tier ?? '');
  return LIMITS[(known ? tier : 'tier0') as Tier];
}

export function isKnownTier(tier: string | undefined): tier is Tier {
  return (ALL_TIERS as readonly string[]).includes(tier ?? '');
}
