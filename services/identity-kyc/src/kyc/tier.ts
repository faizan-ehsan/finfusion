/**
 * KYC tiers and the limits they unlock. Limits are stored as integer minor
 * units of USD-equivalent for reference; each product enforces them per asset.
 * Served by `GET /kyc/tiers` (clients) and `GET /internal/kyc/tier` (services);
 * ADR-004 records why the tiers are what they are.
 */
export type Tier = 'tier0' | 'tier1' | 'tier2' | 'business';

export interface TierLimits {
  tier: Tier;
  label: string;
  dailyTransferMinor: number;
  monthlyTransferMinor: number;
  maxWalletBalanceMinor: number;
  requiredDocuments: string[];
  requiresLiveness: boolean;
  requiresReview: boolean;
}

export const TIER_LIMITS: Record<Tier, TierLimits> = {
  tier0: {
    tier: 'tier0',
    label: 'Unverified',
    dailyTransferMinor: 0,
    monthlyTransferMinor: 0,
    maxWalletBalanceMinor: 5_000_00,
    requiredDocuments: [],
    requiresLiveness: false,
    requiresReview: false,
  },
  tier1: {
    tier: 'tier1',
    label: 'Verified',
    dailyTransferMinor: 1_000_00,
    monthlyTransferMinor: 10_000_00,
    maxWalletBalanceMinor: 50_000_00,
    requiredDocuments: ['cnic_or_passport'],
    requiresLiveness: true,
    requiresReview: false,
  },
  tier2: {
    tier: 'tier2',
    label: 'Fully Verified',
    dailyTransferMinor: 25_000_00,
    monthlyTransferMinor: 250_000_00,
    maxWalletBalanceMinor: 1_000_000_00,
    requiredDocuments: ['cnic_or_passport', 'proof_of_address'],
    requiresLiveness: true,
    requiresReview: true,
  },
  business: {
    tier: 'business',
    label: 'Business',
    dailyTransferMinor: 100_000_00,
    monthlyTransferMinor: 5_000_000_00,
    maxWalletBalanceMinor: 50_000_000_00,
    requiredDocuments: ['incorporation', 'ubo_declaration', 'director_id'],
    requiresLiveness: false,
    requiresReview: true,
  },
};

export const TIER_ORDER: Tier[] = ['tier0', 'tier1', 'tier2', 'business'];
