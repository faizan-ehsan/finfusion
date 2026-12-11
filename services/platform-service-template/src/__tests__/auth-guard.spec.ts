import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SetMetadata, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { DomainError, ErrorCode } from '@finfusion/dto';
import {
  AccessTokenVerifier,
  JwtAuthGuard,
  STATIC_KID,
  defaultJwksUrl,
} from '../auth/jwt-auth.guard.js';
import { IS_PUBLIC_KEY, REQUIRES_STEP_UP, type AuthUser } from '../auth/decorators.js';
import { TraceContext } from '../trace/trace-context.js';

/**
 * The one check every protected route in the platform goes through, which had
 * no test of its own until the Phase 0–7 audit. Token tampering, algorithm
 * confusion, expiry, the rotated-key JWKS path, and the step-up contract.
 */

let staticKey: { publicKey: KeyLike; privateKey: KeyLike };
let rotatedKey: { publicKey: KeyLike; privateKey: KeyLike };
let staticB64: string;
let jwks: Server;
let jwksUrl: string;
let jwksHits = 0;

async function token(
  claims: Record<string, unknown>,
  opts: { key?: KeyLike; kid?: string | null; exp?: string | number } = {},
) {
  const header: { alg: string; kid?: string } = { alg: 'RS256' };
  if (opts.kid !== null) header.kid = opts.kid ?? STATIC_KID;
  return new SignJWT(claims)
    .setProtectedHeader(header)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.key ?? staticKey.privateKey);
}

beforeAll(async () => {
  staticKey = await generateKeyPair('RS256');
  rotatedKey = await generateKeyPair('RS256');
  staticB64 = Buffer.from(await exportSPKI(staticKey.publicKey)).toString('base64');
  const rotatedJwk = { ...(await exportJWK(rotatedKey.publicKey)), kid: 'finfusion-auth-2', alg: 'RS256', use: 'sig' };
  // The auth service's JWKS after a rotation: the new key only.
  jwks = http.createServer((_req, res) => {
    jwksHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [rotatedJwk] }));
  });
  await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', () => r()));
  jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/api/v1/.well-known/jwks.json`;
});

afterAll(async () => {
  await new Promise<void>((r) => jwks.close(() => r()));
});

describe('AccessTokenVerifier', () => {
  it('accepts a token signed with the environment key, with or without a kid, and never calls the network', async () => {
    const v = new AccessTokenVerifier(staticB64, 'http://127.0.0.1:1/never-called');
    expect((await v.verify(await token({ sub: 'u1' }))).sub).toBe('u1');
    expect((await v.verify(await token({ sub: 'u2' }, { kid: null }))).sub).toBe('u2');
  });

  it('accepts a token signed after a key rotation through the JWKS, by kid', async () => {
    const before = jwksHits;
    const v = new AccessTokenVerifier(staticB64, jwksUrl);
    const t = await token({ sub: 'u3' }, { key: rotatedKey.privateKey, kid: 'finfusion-auth-2' });
    expect((await v.verify(t)).sub).toBe('u3');
    expect((await v.verify(t)).sub).toBe('u3'); // cached: one fetch, not two
    expect(jwksHits - before).toBe(1);
  });

  it('refuses a rotated-key token when there is no JWKS to ask', async () => {
    const v = new AccessTokenVerifier(staticB64, undefined);
    const t = await token({ sub: 'u4' }, { key: rotatedKey.privateKey, kid: 'finfusion-auth-2' });
    await expect(v.verify(t)).rejects.toThrow(/signature/i);
  });

  it('refuses a kid the JWKS does not know', async () => {
    const v = new AccessTokenVerifier(staticB64, jwksUrl);
    const t = await token({ sub: 'u5' }, { key: rotatedKey.privateKey, kid: 'finfusion-auth-9' });
    await expect(v.verify(t)).rejects.toThrow();
  });

  it('refuses a tampered payload', async () => {
    const v = new AccessTokenVerifier(staticB64, undefined);
    const [h, , s] = (await token({ sub: 'victim', roles: [] })).split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'victim', roles: ['admin'], exp: 9_999_999_999 })).toString('base64url');
    await expect(v.verify(`${h}.${forged}.${s}`)).rejects.toThrow(/signature/i);
  });

  it('refuses algorithm confusion — an HS256 token keyed with the public key — and alg none', async () => {
    const v = new AccessTokenVerifier(staticB64, undefined);
    const hs = await new SignJWT({ sub: 'x' })
      .setProtectedHeader({ alg: 'HS256', kid: STATIC_KID })
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(Buffer.from(staticB64, 'base64').toString('utf8')));
    await expect(v.verify(hs)).rejects.toThrow();
    const none = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub: 'x' }),
    ).toString('base64url')}.`;
    await expect(v.verify(none)).rejects.toThrow();
  });

  it('refuses an expired token', async () => {
    const v = new AccessTokenVerifier(staticB64, undefined);
    const t = await token({ sub: 'u6' }, { exp: Math.floor(Date.now() / 1000) - 60 });
    await expect(v.verify(t)).rejects.toThrow(/exp/);
  });

  it('says so when it has neither a key nor a JWKS', async () => {
    const v = new AccessTokenVerifier(undefined, undefined);
    await expect(v.verify(await token({ sub: 'u7' }))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('finds the JWKS from JWKS_URL first, then AUTH_SERVICE_URL, else none', () => {
    expect(defaultJwksUrl({ JWKS_URL: 'https://a/jwks', AUTH_SERVICE_URL: 'http://b' })).toBe('https://a/jwks');
    expect(defaultJwksUrl({ AUTH_SERVICE_URL: 'http://auth:3002//' })).toBe(
      'http://auth:3002/api/v1/.well-known/jwks.json',
    );
    expect(defaultJwksUrl({})).toBeUndefined();
  });
});

describe('JwtAuthGuard', () => {
  const reflector = new Reflector();
  class Ctl {}
  const plain = () => undefined;
  const open = () => undefined;
  const sensitive = () => undefined;
  SetMetadata(IS_PUBLIC_KEY, true)(open);
  SetMetadata(REQUIRES_STEP_UP, true)(sensitive);

  const ctx = (handler: () => void, authorization?: string) => {
    const req: { user?: AuthUser; header: (n: string) => string | undefined } = {
      header: (n: string) => (n.toLowerCase() === 'authorization' ? authorization : undefined),
    };
    const context = {
      getHandler: () => handler,
      getClass: () => Ctl,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return { context, req };
  };
  const guard = () => new JwtAuthGuard(reflector, staticB64, undefined);

  it('lets a @Public route through without a token', async () => {
    expect(await guard().canActivate(ctx(open).context)).toBe(true);
  });

  it('refuses a missing, malformed or invalid bearer with 401', async () => {
    await expect(guard().canActivate(ctx(plain).context)).rejects.toThrow(/Missing bearer/);
    await expect(guard().canActivate(ctx(plain, 'Basic abc').context)).rejects.toThrow(/Missing bearer/);
    await expect(guard().canActivate(ctx(plain, 'Bearer').context)).rejects.toThrow(/Missing bearer/);
    await expect(guard().canActivate(ctx(plain, 'Bearer not.a.jwt').context)).rejects.toThrow(
      /Invalid or expired/,
    );
    await expect(
      new JwtAuthGuard(reflector, undefined, undefined).canActivate(
        ctx(plain, `Bearer ${await token({ sub: 'x' })}`).context,
      ),
    ).rejects.toThrow(/not configured/);
  });

  it('attaches the user and puts the user id on the trace', async () => {
    const { context, req } = ctx(plain, `bearer ${await token({ sub: 'u8', tier: 'tier2' })}`);
    const trace = { traceId: 't-1' } as { traceId: string; userId?: string };
    await TraceContext.run(trace, () => guard().canActivate(context));
    expect(req.user).toMatchObject({ sub: 'u8', tier: 'tier2' });
    expect(trace.userId).toBe('u8');
  });

  it('answers a step-up route without stepUp with the step_up_required code, and passes one with it', async () => {
    const without = guard().canActivate(ctx(sensitive, `Bearer ${await token({ sub: 'u9' })}`).context);
    await expect(without).rejects.toBeInstanceOf(DomainError);
    await expect(without).rejects.toMatchObject({ code: ErrorCode.STEP_UP_REQUIRED });
    const withIt = ctx(sensitive, `Bearer ${await token({ sub: 'u9', stepUp: true })}`);
    expect(await guard().canActivate(withIt.context)).toBe(true);
  });
});
