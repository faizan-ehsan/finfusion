import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { loadMerchantEnv } from '../config/env.js';

export interface ResolvedUser {
  userId: string;
  displayName: string;
  tag: string | null;
}

const API = '/api/v1';

/**
 * user-profile's internal lookups: turning the handle an owner types into a
 * teammate's user id, and user ids back into names for the team table.
 *
 * Internal routes, never the public `/profile/resolve`: the public one is
 * throttled as a lookup oracle, and inviting a teammate is not a reason to
 * spend the inviter's lookup budget.
 */
@Injectable()
export class ProfileClient {
  private readonly env = loadMerchantEnv();

  /** @tag, email or phone → a user. A handle nobody owns is a 404 with a plain message. */
  async resolve(handle: string): Promise<ResolvedUser> {
    const res = await this.fetch(`/internal/profile/resolve?handle=${encodeURIComponent(handle)}`);
    if (res.status === 404) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'No FinFusion account matches that @tag, email or phone');
    }
    if (!res.ok) throw new ServiceUnavailableException(`Profile lookup unavailable (${res.status})`);
    const body = (await res.json()) as ResolvedUser;
    return { userId: body.userId, displayName: body.displayName, tag: body.tag ?? null };
  }

  /**
   * Display names for a set of users. Degrades to an empty map rather than
   * failing the team page: a table of "Member" rows is better than no table.
   */
  async displayNames(userIds: string[]): Promise<Record<string, string>> {
    const unique = [...new Set(userIds)].slice(0, 100);
    if (unique.length === 0) return {};
    try {
      const res = await this.fetch(`/internal/profile/display-names?ids=${unique.join(',')}`);
      if (!res.ok) return {};
      const body = (await res.json()) as { data?: Record<string, string> };
      return body.data ?? {};
    } catch {
      return {};
    }
  }

  private fetch(path: string): Promise<Response> {
    return fetch(`${this.env.PROFILE_SERVICE_URL}${API}${path}`, {
      headers: { 'x-internal-key': this.env.INTERNAL_API_KEY },
      signal: AbortSignal.timeout(5_000),
    });
  }
}
