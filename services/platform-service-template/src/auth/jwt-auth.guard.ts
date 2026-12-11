import {
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  importSPKI,
  jwtVerify,
  type JWTVerifyGetKey,
  type KeyLike,
} from 'jose';
import { decodePem } from '@finfusion/config';
import { IS_PUBLIC_KEY, REQUIRES_STEP_UP, type AuthUser } from './decorators.js';
import { TraceContext } from '../trace/trace-context.js';

const ALG = 'RS256';

/** The kid of the key every service holds as `JWT_PUBLIC_KEY` (the auth service's first key). */
export const STATIC_KID = 'finfusion-auth-1';

/**
 * Verifies RS256 access tokens against the service's configured public key.
 * Public routes (@Public) are skipped. Step-up routes (@RequiresStepUp) require
 * a token whose `stepUp` claim is true. Attaches the user to the request and
 * the userId to the trace context.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly verifier: AccessTokenVerifier;

  constructor(
    private readonly reflector: Reflector,
    publicKeyBase64: string | undefined,
    jwksUrl: string | undefined = defaultJwksUrl(),
  ) {
    this.verifier = new AccessTokenVerifier(publicKeyBase64, jwksUrl);
  }

  private verify(token: string) {
    return this.verifier.verify(token);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const token = extractBearer(req);
    if (!token) throw new UnauthorizedException('Missing bearer token');

    let user: AuthUser;
    try {
      user = (await this.verify(token)) as AuthUser;
    } catch (e) {
      if (e instanceof UnauthorizedException) throw e;
      throw new UnauthorizedException('Invalid or expired token');
    }

    const requiresStepUp = this.reflector.getAllAndOverride<boolean>(REQUIRES_STEP_UP, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiresStepUp && user.stepUp !== true) {
      /*
       * `step_up_required` as the error **code**, not as the message of a
       * generic 403 (P5.11).
       *
       * This threw `ForbiddenException('step_up_required')`, which the error
       * filter renders as `{ code: 'forbidden', message: 'step_up_required' }`.
       * Every other step-up in the platform — payments' first payment to a new
       * recipient, auto-pay, schedules — is a `DomainError` whose code is
       * `step_up_required`, and the clients branch on the code. So on every
       * route gated by *this* guard (card reveal, PIN, wallet provisioning) the
       * mobile app saw an ordinary "forbidden", never offered the step-up, and
       * showed "could not show the card details". The web only worked because
       * its card pages matched the message with a regex.
       *
       * Found by the P5.11 acceptance walk asserting the code, which is the
       * contract, rather than the status, which a plain forbidden also has. The
       * message still says "step-up" so the older regex keeps matching.
       */
      throw new DomainError(
        ErrorCode.STEP_UP_REQUIRED,
        'This needs a step-up: confirm it is you, then try again.',
      );
    }

    req.user = user;
    TraceContext.set({ userId: user.sub });
    return true;
  }
}

/**
 * Verifies a FinFusion access token — the guard's check, usable where there is
 * no HTTP request (the notification service's socket handshake). Phase 0–7
 * audit: both used to import the environment key directly, so a token signed
 * after a key rotation would have been refused everywhere.
 */
export class AccessTokenVerifier {
  private publicKey: KeyLike | null = null;
  private remote: JWTVerifyGetKey | null = null;

  constructor(
    private readonly publicKeyBase64: string | undefined,
    private readonly jwksUrl: string | undefined = defaultJwksUrl(),
  ) {}

  /**
   * The key that signed this token. The environment key (`STATIC_KID`, or no
   * `kid` at all — every token before key rotation) is checked locally, with no
   * network; a token signed after the auth service rotated its key carries the
   * new `kid`, which only the auth service's JWKS knows (`JWKS_URL`, cached by
   * jose and refetched when an unknown `kid` appears). Phase 0–7 audit.
   */
  async verify(token: string) {
    const { kid } = decodeProtectedHeader(token);
    const options = { algorithms: [ALG] };
    if (this.publicKeyBase64 && (!kid || kid === STATIC_KID || !this.jwksUrl)) {
      const { payload } = await jwtVerify(token, await this.getKey(), options);
      return payload;
    }
    if (this.jwksUrl) {
      this.remote ??= createRemoteJWKSet(new URL(this.jwksUrl), {
        cooldownDuration: 30_000,
        cacheMaxAge: 10 * 60_000,
      });
      const { payload } = await jwtVerify(token, this.remote, options);
      return payload;
    }
    throw new UnauthorizedException('Auth not configured (missing JWT public key)');
  }

  private async getKey(): Promise<KeyLike> {
    if (!this.publicKey) {
      this.publicKey = await importSPKI(decodePem(this.publicKeyBase64!), ALG);
    }
    return this.publicKey;
  }
}

/**
 * `JWKS_URL` when set; otherwise the auth service's own JWKS, found from
 * `AUTH_SERVICE_URL` (which `restart-all.ps1` gives every service, wherever
 * Windows let it bind). Neither set — the unit and integration suites — means
 * the environment key only, as before.
 */
export function defaultJwksUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.JWKS_URL) return env.JWKS_URL;
  if (env.AUTH_SERVICE_URL) return `${env.AUTH_SERVICE_URL.replace(/\/+$/, '')}/api/v1/.well-known/jwks.json`;
  return undefined;
}

function extractBearer(req: Request): string | null {
  const header = req.header('authorization');
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value : null;
}
