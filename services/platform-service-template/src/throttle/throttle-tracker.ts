import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { isIP } from 'node:net';

/**
 * Who a rate limit counts against.
 *
 * ## Why not the default (the socket address)
 *
 * Every public request reaches a service through the gateway, so the socket
 * address of every request is the gateway's. The throttler's default tracker
 * therefore counted the whole platform as one caller: the step-up route's five
 * tries a minute were five tries a minute *for everyone*, and one person
 * mistyping a code six times locked every other user out of card reveal and
 * first payments until the minute was up. The Phase 0–7 audit's battery hit
 * exactly that — walks for different users stepping up one after another were
 * answered 429.
 *
 * ## What it counts against instead
 *
 * 1. **The signed-in account**, when the request carries a verified session
 *    (`req.user`, set by `JwtAuthGuard`, which the platform module runs before
 *    the throttler). That is the right unit for step-up and two-step sign-in:
 *    the thing being guessed is one account's code, so the budget belongs to
 *    that account whichever address the guesses come from.
 * 2. **The client's address** otherwise — the last `X-Forwarded-For` entry when
 *    the socket peer is the gateway (loopback), because that is the entry the
 *    gateway itself appended; anything earlier is whatever the client claimed.
 *    The same rule as `services/merchant/src/api-keys/client-ip.ts`.
 *
 * Only a verified identity is used. Reading `sub` out of an unverified bearer
 * token would let anyone spend a victim's budget with a forged token.
 */
export function throttleTracker(req: {
  user?: { sub?: unknown };
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
  ip?: string;
}): string {
  const sub = req.user?.sub;
  if (typeof sub === 'string' && sub.length > 0) return `user:${sub}`;
  return `ip:${clientAddress(req.socket?.remoteAddress ?? req.ip, req.headers?.['x-forwarded-for'])}`;
}

export function clientAddress(socketIp: string | undefined, forwardedFor: string | string[] | undefined): string {
  const peer = normalise(socketIp ?? '');
  if (peer !== '127.0.0.1' && peer !== '::1') return peer || 'unknown';
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const hops = header
    .split(',')
    .map((h) => normalise(h.trim()))
    .filter((h) => isIP(h) !== 0);
  return hops.at(-1) ?? peer;
}

function normalise(ip: string): string {
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

/** The platform's throttler: the stock guard, counting per account or per client (see above). */
@Injectable()
export class PlatformThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    return throttleTracker(req);
  }
}
