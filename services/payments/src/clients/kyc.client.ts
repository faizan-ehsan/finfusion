import { Injectable, Logger } from '@nestjs/common';
import { TraceContext } from '@finfusion/platform';
import { loadPaymentsEnv } from '../config/env.js';

/**
 * A user's current KYC tier, for code paths that have no token to read it from.
 *
 * ## Why any of this is needed
 *
 * `tier` is a JWT claim, which is fine while a person is driving the request.
 * Anything unattended — a scheduled payment, an auto-pay rule, an accrual job —
 * has no token, and those are the paths where limits matter most because nobody
 * is watching.
 *
 * M03 passed `tier: undefined` on scheduled runs, next to a comment saying the
 * user "should be judged at the tier they hold now". `limitsFor(undefined)`
 * resolves to tier0, so every unattended run used the most restrictive limits
 * regardless of who owned the instruction. Conservative, so nothing broke —
 * until auto-pay, where a tier0 ceiling of $200 per payment refuses most
 * electricity bills and the feature just looks broken.
 *
 * ## Failing closed, and why it is not cached
 *
 * An unreachable KYC service resolves to `tier0`, never to the last known
 * answer and never to unlimited: an unavailable limit check is not a passed
 * limit check, and that is the same rule `RiskService` applies to valuation.
 *
 * No cache, for the reason `ProfileClient` keeps none: a cached tier is stale
 * exactly when it matters — right after a downgrade — and a downgrade that
 * takes effect "within five minutes" is not a downgrade.
 */
@Injectable()
export class KycClient {
  private readonly logger = new Logger(KycClient.name);
  private readonly env = loadPaymentsEnv();

  /**
   * The user's tier, or `'tier0'` if it cannot be determined.
   *
   * Returns a value rather than throwing on purpose: every caller is a job that
   * would otherwise have to decide what an outage means, and they would each
   * decide differently. One answer, decided here.
   */
  async tierOf(userId: string): Promise<string> {
    const url = `${this.env.KYC_SERVICE_URL}/api/v1/internal/kyc/tier?userId=${encodeURIComponent(userId)}`;
    try {
      const res = await fetch(url, {
        headers: {
          'x-internal-key': this.env.INTERNAL_API_KEY,
          ...(TraceContext.get()?.traceId ? { 'x-trace-id': TraceContext.get()!.traceId } : {}),
        },
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) {
        this.logger.warn(`kyc tier lookup for ${userId} returned ${res.status}; assuming tier0`);
        return 'tier0';
      }
      const body = (await res.json()) as { tier?: string };
      return body.tier ?? 'tier0';
    } catch (e) {
      this.logger.warn(`kyc service unreachable for tier lookup: ${(e as Error).message}`);
      return 'tier0';
    }
  }
}
