import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { TraceContext } from '@finfusion/platform';
import { loadPaymentsEnv } from '../config/env.js';

/** A saved contact, as `user-profile` stores it. */
export interface ContactRecord {
  id: string;
  name: string;
  tag: string | null;
  email: string | null;
  phone: string | null;
  favorite: boolean;
}

/** The three things a handle can turn out to be. */
export type HandleMatch = 'tag' | 'email' | 'phone';

export interface ResolvedRecipient {
  userId: string;
  displayName: string;
  tag: string | null;
  avatarKey: string | null;
  /**
   * How the recipient was found. `direct` means they were not matched from a
   * handle at all — settling a request or paying a link already knows the user
   * id, and claiming it came from a @tag would be a small lie recorded on every
   * such payment.
   */
  matchedOn: HandleMatch | 'direct';
}

/**
 * What `resolve()` returns: it always matched a handle, so `direct` is not
 * among the possibilities. Narrowing here rather than at each call site means
 * the impossible case cannot be reached by construction.
 */
export type HandleResolvedRecipient = ResolvedRecipient & { matchedOn: HandleMatch };

/**
 * Recipient resolution against the user-profile service.
 *
 * The payments service deliberately keeps no copy of tags, emails or phone
 * numbers. A local cache of "who owns @ali" would be stale exactly when it
 * matters most — right after someone releases a tag and someone else claims it,
 * which is the moment a cached answer sends money to the wrong person.
 */
@Injectable()
export class ProfileClient {
  private readonly logger = new Logger(ProfileClient.name);
  private readonly env = loadPaymentsEnv();

  /** Resolves an @tag / email / phone. Throws 404 when nothing matches. */
  async resolve(handle: string): Promise<HandleResolvedRecipient> {
    const traceId = TraceContext.get()?.traceId;
    const url = `${this.env.USER_PROFILE_SERVICE_URL}/api/v1/internal/profile/resolve?handle=${encodeURIComponent(handle)}`;

    const res = await fetch(url, {
      headers: {
        'x-internal-key': this.env.INTERNAL_API_KEY,
        ...(traceId ? { 'x-trace-id': traceId } : {}),
      },
    }).catch((e: unknown) => {
      this.logger.error(`user-profile unreachable: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Recipient lookup unavailable');
    });

    if (res.status === 404) throw new NotFoundException('No account matches that handle');
    if (!res.ok) {
      throw new ServiceUnavailableException(`Recipient lookup failed (${res.status})`);
    }
    return (await res.json()) as HandleResolvedRecipient;
  }

  /**
   * Resolves many handles in one call — payout validation (M04, screen 46).
   *
   * Returns a map keyed on the handle exactly as passed, with **absent** meaning
   * unresolved. Absent rather than an error per handle, because in a 10,000-row
   * payroll file a handful of unknown recipients is an ordinary outcome the
   * uploader fixes in their own file, not an exception.
   *
   * Sent as POST because ten thousand handles do not fit in a query string, and
   * because a payroll file's worth of recipients should not be written into an
   * access log.
   */
  async resolveMany(handles: string[]): Promise<Record<string, HandleResolvedRecipient>> {
    if (handles.length === 0) return {};
    const traceId = TraceContext.get()?.traceId;

    const res = await fetch(
      `${this.env.USER_PROFILE_SERVICE_URL}/api/v1/internal/profile/resolve-many`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-key': this.env.INTERNAL_API_KEY,
          ...(traceId ? { 'x-trace-id': traceId } : {}),
        },
        body: JSON.stringify({ handles }),
      },
    ).catch((e: unknown) => {
      this.logger.error(`user-profile unreachable for bulk resolve: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Recipient lookup unavailable');
    });

    if (!res.ok) {
      // Fails loud, unlike `favoriteContacts`. A validation pass that quietly
      // treated every recipient as unknown would tell the uploader their whole
      // file is wrong.
      throw new ServiceUnavailableException(`Bulk recipient lookup failed (${res.status})`);
    }
    const body = (await res.json()) as { data?: Record<string, HandleResolvedRecipient> };
    return body.data ?? {};
  }

  /**
   * A user's starred contacts.
   *
   * Read live rather than mirrored: payments has no address book of its own, so
   * there is nothing here that can go stale. Callers treat failure as "no
   * favourites" — a recipient picker missing its shortcuts is a degraded
   * experience, not a broken one.
   */
  async favoriteContacts(userId: string): Promise<ContactRecord[]> {
    const traceId = TraceContext.get()?.traceId;
    const url =
      `${this.env.USER_PROFILE_SERVICE_URL}/api/v1/internal/contacts` +
      `?userId=${encodeURIComponent(userId)}&favorite=true`;

    const res = await fetch(url, {
      headers: {
        'x-internal-key': this.env.INTERNAL_API_KEY,
        ...(traceId ? { 'x-trace-id': traceId } : {}),
      },
    }).catch((e: unknown) => {
      this.logger.warn(`user-profile unreachable for contacts: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Contact lookup unavailable');
    });

    if (!res.ok) throw new ServiceUnavailableException(`Contact lookup failed (${res.status})`);
    const body = (await res.json()) as { data: ContactRecord[] };
    return body.data ?? [];
  }

  /**
   * Display names for user ids, for copy that names a counterparty.
   *
   * Returns a partial map: an id with no profile is simply absent, and callers
   * fall back to generic wording. A notification that says "a FinFusion user"
   * is better than one that never arrives because a name was missing.
   */
  async displayNames(userIds: string[]): Promise<Record<string, string>> {
    if (userIds.length === 0) return {};
    const traceId = TraceContext.get()?.traceId;
    const url =
      `${this.env.USER_PROFILE_SERVICE_URL}/api/v1/internal/profile/display-names` +
      `?ids=${encodeURIComponent(userIds.join(','))}`;

    const res = await fetch(url, {
      headers: {
        'x-internal-key': this.env.INTERNAL_API_KEY,
        ...(traceId ? { 'x-trace-id': traceId } : {}),
      },
    }).catch((e: unknown) => {
      this.logger.warn(`user-profile unreachable for display names: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Profile lookup unavailable');
    });

    if (!res.ok) throw new ServiceUnavailableException(`Profile lookup failed (${res.status})`);
    const body = (await res.json()) as { data: Record<string, string> };
    return body.data ?? {};
  }

  /**
   * `@tag`s for a set of user ids, so a directory entry can be addressed and not
   * merely displayed.
   *
   * Fails soft, unlike `displayNames`: a missing name leaves a row unlabelled
   * and is worth surfacing, whereas a missing tag only costs one entry its
   * shortcut. Taking down the whole recents list over that would be the wrong
   * trade.
   */
  async tags(userIds: string[]): Promise<Record<string, string>> {
    if (userIds.length === 0) return {};
    const traceId = TraceContext.get()?.traceId;
    const url =
      `${this.env.USER_PROFILE_SERVICE_URL}/api/v1/internal/profile/tags` +
      `?ids=${encodeURIComponent(userIds.join(','))}`;

    try {
      const res = await fetch(url, {
        headers: {
          'x-internal-key': this.env.INTERNAL_API_KEY,
          ...(traceId ? { 'x-trace-id': traceId } : {}),
        },
      });
      if (!res.ok) return {};
      const body = (await res.json()) as { data: Record<string, string> };
      return body.data ?? {};
    } catch (e) {
      this.logger.warn(`user-profile unreachable for tags: ${(e as Error).message}`);
      return {};
    }
  }
}
