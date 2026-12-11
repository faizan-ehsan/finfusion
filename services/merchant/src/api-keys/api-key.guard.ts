import {
  Injectable,
  SetMetadata,
  createParamDecorator,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { TraceContext } from '@finfusion/platform';
import { ApiAuthError, ApiKeysService, type ApiPrincipal, type AuthFailure } from './api-keys.service.js';
import { clientIp } from './client-ip.js';
import type { ApiPermission } from './api-permissions.js';

export const API_PERMISSION = 'merchantApiPermission';

/**
 * The parts of the HTTP request and response this guard touches — described
 * here rather than imported from `express`, which this package does not depend
 * on and should not start depending on for four fields.
 */
interface SignedHttpRequest {
  method: string;
  originalUrl: string;
  headers: Record<string, string | string[] | undefined>;
  header(name: string): string | undefined;
  socket: { remoteAddress?: string };
  rawBody?: Buffer;
  apiPrincipal?: ApiPrincipal;
}
interface HeaderWriter {
  setHeader(name: string, value: string | number): unknown;
}

/** The permission a server-API route needs. A route without one only needs a valid key. */
export const RequiresApiPermission = (permission: ApiPermission) => SetMetadata(API_PERMISSION, permission);

/** The key a signed request is acting as. */
export const CurrentApiKey = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): ApiPrincipal =>
    ctx.switchToHttp().getRequest<SignedHttpRequest & { apiPrincipal: ApiPrincipal }>().apiPrincipal,
);

/**
 * Plain words for each refusal. Specific on purpose: "invalid credentials" for
 * everything is the most common reason an integration takes a day instead of a
 * minute, and none of these tells an attacker anything they could not learn by
 * trying — a wrong key id and a wrong signature are both still refused.
 */
const MESSAGES: Record<AuthFailure, string> = {
  missing_key: 'Send your key id in the X-FF-Key header.',
  unknown_key: 'That API key does not exist.',
  revoked: 'That API key has been revoked.',
  expired: 'That API key was rotated and its grace period is over — use the new one.',
  merchant_inactive: 'This business is suspended. Contact support.',
  live_not_enabled: 'Live keys work only while the business is verified.',
  missing_signature: 'Sign the request: send X-FF-Timestamp, X-FF-Nonce and X-FF-Signature.',
  malformed_timestamp: 'X-FF-Timestamp must be unix seconds.',
  malformed_nonce: 'X-FF-Nonce must be 16–64 characters of A–Z, a–z, 0–9, _ or -, new for every request.',
  stale: 'X-FF-Timestamp is more than five minutes from the server clock. Check your clock, then sign again.',
  bad_signature: 'The signature does not match. Sign "<timestamp>.<nonce>.<METHOD>.<path>.<sha256(body)>" with your secret.',
  replayed: 'This nonce was already used. Send a new X-FF-Nonce with every request.',
  ip_not_allowed: 'This key is not allowed from this IP address.',
};

/** Requests per minute per key. Server-to-server traffic comes from few addresses, so per-IP limits do not fit. */
export const RATE_LIMIT_PER_MINUTE = 600;

/**
 * Failed authentications per minute per client IP.
 *
 * The per-key limit only starts once a request has proved which key it is, so
 * on its own it leaves the unauthenticated path unlimited: a stranger with no
 * key could send as many requests as the network allows, each costing a key
 * lookup and an HMAC. This bounds exactly that path. Counted on *failures*, so
 * a busy, correctly-signing backend behind one address never meets it, and
 * checked before any work is done, so a client over it costs a map lookup.
 */
export const FAILED_AUTH_PER_MINUTE_PER_IP = 60;

/** Past this many tracked windows, expired ones are swept before adding another. */
const MAX_TRACKED_WINDOWS = 10_000;

/**
 * Authenticates the merchant server API: HMAC-signed requests (`signing.ts`),
 * checked for revocation, expiry, timestamp, replay and IP allowlist, then for
 * the route's permission. Routes using it are `@Public()` to the JWT guard —
 * a merchant's backend has no user token — and this guard is the whole of their
 * authentication.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly windows = new Map<string, { count: number; reset: number }>();
  private readonly failures = new Map<string, { count: number; reset: number }>();

  constructor(
    private readonly keys: ApiKeysService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<SignedHttpRequest>();
    const res = context.switchToHttp().getResponse<HeaderWriter>();
    const ip = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for']);

    const failing = this.failures.get(ip);
    if (failing && Date.now() <= failing.reset && failing.count >= FAILED_AUTH_PER_MINUTE_PER_IP) {
      res.setHeader('Retry-After', Math.ceil((failing.reset - Date.now()) / 1000));
      throw new DomainError(
        ErrorCode.RATE_LIMITED,
        `Too many requests that failed to authenticate from this address. Check your key id and signing, then retry in a minute.`,
      );
    }

    let principal: ApiPrincipal;
    try {
      principal = await this.keys.authenticate({
        keyId: req.header('x-ff-key') ?? undefined,
        timestamp: req.header('x-ff-timestamp') ?? undefined,
        nonce: req.header('x-ff-nonce') ?? undefined,
        signature: req.header('x-ff-signature') ?? undefined,
        method: req.method,
        pathWithQuery: req.originalUrl,
        rawBody: req.rawBody,
        ip,
      });
    } catch (e) {
      if (e instanceof ApiAuthError) {
        this.count(this.failures, ip);
        const forbidden = e.failure === 'ip_not_allowed' || e.failure === 'merchant_inactive' || e.failure === 'live_not_enabled';
        throw new DomainError(forbidden ? ErrorCode.FORBIDDEN : ErrorCode.UNAUTHENTICATED, MESSAGES[e.failure], [
          { issue: e.failure },
        ]);
      }
      throw e;
    }

    this.rateLimit(principal.apiKeyId, res);

    const needed = this.reflector.getAllAndOverride<ApiPermission | undefined>(API_PERMISSION, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (needed && !principal.permissions.includes(needed)) {
      throw new DomainError(ErrorCode.FORBIDDEN, `This API key does not have the ${needed} permission.`, [
        { field: 'permissions', issue: `missing:${needed}` },
      ]);
    }

    req.apiPrincipal = principal;
    res.setHeader('x-ff-mode', principal.mode);
    TraceContext.set({ userId: `api_key:${principal.apiKeyId}` });
    return true;
  }

  /** One more in `key`'s current one-minute window, starting a new window when the last has passed. */
  private count(windows: Map<string, { count: number; reset: number }>, key: string) {
    const now = Date.now();
    let w = windows.get(key);
    if (!w || now > w.reset) {
      if (!w && windows.size >= MAX_TRACKED_WINDOWS) {
        // Bounded memory: a spray of spoofed addresses must not grow the map forever.
        for (const [k, v] of windows) if (now > v.reset) windows.delete(k);
      }
      w = { count: 0, reset: now + 60_000 };
      windows.set(key, w);
    }
    w.count++;
    return w;
  }

  private rateLimit(apiKeyId: string, res: HeaderWriter): void {
    const now = Date.now();
    const w = this.count(this.windows, apiKeyId);
    res.setHeader('X-RateLimit-Limit', RATE_LIMIT_PER_MINUTE);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, RATE_LIMIT_PER_MINUTE - w.count));
    res.setHeader('X-RateLimit-Reset', Math.ceil(w.reset / 1000));
    if (w.count > RATE_LIMIT_PER_MINUTE) {
      res.setHeader('Retry-After', Math.ceil((w.reset - now) / 1000));
      throw new DomainError(ErrorCode.RATE_LIMITED, `At most ${RATE_LIMIT_PER_MINUTE} requests a minute per key.`);
    }
  }
}
