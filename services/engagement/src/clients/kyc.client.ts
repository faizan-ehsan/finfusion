import { Injectable, Logger } from '@nestjs/common';
import { loadEngagementEnv } from '../config/env.js';

/** The KYC tiers, weakest first (identity-kyc `tier.ts`). */
export const TIER_ORDER = ['tier0', 'tier1', 'tier2', 'business'] as const;
export type Tier = (typeof TIER_ORDER)[number];

/** True when `tier` is at least `min`. An unknown tier is tier0. */
export function tierAtLeast(tier: string | undefined, min: Tier): boolean {
  const at = TIER_ORDER.indexOf((tier ?? 'tier0') as Tier);
  return (at < 0 ? 0 : at) >= TIER_ORDER.indexOf(min);
}

/**
 * A user's current KYC tier, read live from identity-kyc — the customer at an
 * agent's counter has no token here, and a cached tier is stale exactly when it
 * matters (payments' `KycClient` explains). An outage resolves to `tier0`: an
 * unavailable check is not a passed one.
 */
@Injectable()
export class KycClient {
  private readonly logger = new Logger(KycClient.name);
  private readonly env = loadEngagementEnv();

  async tierOf(userId: string): Promise<Tier> {
    try {
      const res = await fetch(`${this.env.KYC_SERVICE_URL}/api/v1/internal/kyc/tier?userId=${encodeURIComponent(userId)}`, {
        headers: { 'x-internal-key': this.env.INTERNAL_API_KEY },
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) {
        this.logger.warn(`kyc tier lookup for ${userId} returned ${res.status}; assuming tier0`);
        return 'tier0';
      }
      const body = (await res.json()) as { tier?: string };
      return (TIER_ORDER as readonly string[]).includes(body.tier ?? '') ? (body.tier as Tier) : 'tier0';
    } catch (e) {
      this.logger.warn(`kyc service unreachable for tier lookup: ${(e as Error).message}`);
      return 'tier0';
    }
  }
}
