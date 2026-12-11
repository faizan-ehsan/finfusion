import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  SignJWT,
  jwtVerify,
  decodeProtectedHeader,
  importPKCS8,
  importSPKI,
  exportJWK,
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  type KeyLike,
  type JWTPayload,
  type JWK,
} from 'jose';
import { and, eq, lt, ne } from 'drizzle-orm';
import { decodePem } from '@finfusion/config';
import { loadAuthEnv } from '../config/env.js';
import { DB, type AuthDb } from '../db/db.module.js';
import { signingKeys } from '../db/schema.js';
import { CryptoService } from '../crypto/crypto.service.js';

const ALG = 'RS256';

/**
 * The id of the key that comes from the environment. It is what every service
 * already holds as `JWT_PUBLIC_KEY`, and what the JWKS has always published.
 */
export const ENV_KID = 'finfusion-auth-1';

export interface AccessTokenClaims {
  sub: string;
  tier: string;
  roles: string[];
  sid: string;
  stepUp?: boolean;
}

interface LoadedKey {
  kid: string;
  status: 'active' | 'retiring' | 'retired';
  createdAt: Date;
  rotatedAt: Date | null;
  publicKey: KeyLike;
  privateKey: KeyLike;
}

/**
 * Issues and verifies RS256 access tokens. Refresh tokens are opaque random
 * strings (managed + hashed in AuthService); only the access token is a JWT.
 *
 * ## Signing keys and their rotation (M01 §4, the Phase 0–7 audit)
 *
 * Keys live in `identity.signing_keys`. The first is the key from the
 * environment, recorded under `ENV_KID`. Every `JWT_KEY_ROTATION_DAYS` the
 * maintenance job makes a new RSA key and makes it the signer; the old one is
 * marked `retiring` and stays in the JWKS for as long as a token it signed can
 * still be alive (the access-token lifetime, plus five minutes), then `retired`
 * and dropped. Every token carries the `kid` of the key that signed it.
 *
 * The other services verify with the environment key first (no network) and
 * fall back to the JWKS for a `kid` they do not hold — see the platform's
 * `JwtAuthGuard`. Before this, there was one key, forever.
 */
@Injectable()
export class TokenService implements OnModuleInit {
  private readonly logger = new Logger(TokenService.name);
  private readonly keys = new Map<string, LoadedKey>();
  private activeKid = ENV_KID;
  private issuer!: string;
  private accessTtl!: number;
  private refreshTtl!: number;

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly crypto: CryptoService,
  ) {}

  async onModuleInit(): Promise<void> {
    const env = loadAuthEnv();
    this.issuer = env.ISSUER;
    this.accessTtl = env.JWT_ACCESS_TTL;
    this.refreshTtl = env.JWT_REFRESH_TTL;

    const privatePem = decodePem(env.JWT_PRIVATE_KEY);
    const publicPem = decodePem(env.JWT_PUBLIC_KEY);
    // The environment key, always loaded: it verifies tokens signed before the
    // key table existed, and it is the first row when the table is empty.
    this.keys.set(ENV_KID, {
      kid: ENV_KID,
      status: 'active',
      createdAt: new Date(),
      rotatedAt: null,
      privateKey: await importPKCS8(privatePem, ALG),
      publicKey: await importSPKI(publicPem, ALG),
    });
    await this.handle.db
      .insert(signingKeys)
      .values({ kid: ENV_KID, privateKeyEnc: this.crypto.encrypt(privatePem), publicKeyPem: publicPem, status: 'active' })
      .onConflictDoNothing();
    await this.reload();
  }

  get refreshTtlSeconds(): number {
    return this.refreshTtl;
  }

  /** The kid new tokens are signed with. */
  get currentKid(): string {
    return this.activeKid;
  }

  /** Re-read the key table — after a rotation here, or one made by another instance. */
  async reload(): Promise<void> {
    const rows = await this.handle.db.select().from(signingKeys).where(ne(signingKeys.status, 'retired'));
    for (const r of rows) {
      const known = this.keys.get(r.kid);
      if (known) {
        known.status = r.status;
        known.createdAt = r.createdAt;
        known.rotatedAt = r.rotatedAt;
        continue;
      }
      this.keys.set(r.kid, {
        kid: r.kid,
        status: r.status,
        createdAt: r.createdAt,
        rotatedAt: r.rotatedAt,
        privateKey: await importPKCS8(this.crypto.decrypt(r.privateKeyEnc), ALG),
        publicKey: await importSPKI(r.publicKeyPem, ALG),
      });
    }
    const live = new Set(rows.map((r) => r.kid));
    for (const kid of [...this.keys.keys()]) {
      // The environment key stays loaded to verify old tokens even once retired;
      // it simply stops being published.
      if (!live.has(kid) && kid !== ENV_KID) this.keys.delete(kid);
      if (!live.has(kid) && kid === ENV_KID) this.keys.get(kid)!.status = 'retired';
    }
    const active = rows.find((r) => r.status === 'active');
    if (active) this.activeKid = active.kid;
  }

  /**
   * Rotate if the active key is older than `JWT_KEY_ROTATION_DAYS`, and retire
   * any retiring key whose last token has expired. Returns what it did.
   */
  async rotateIfDue(now = new Date()): Promise<{ rotated: string | null; retired: string[] }> {
    const env = loadAuthEnv();
    let rotated: string | null = null;
    const days = env.JWT_KEY_ROTATION_DAYS;
    const active = this.keys.get(this.activeKid);
    if (days > 0 && active && now.getTime() - active.createdAt.getTime() >= days * 86_400_000) {
      rotated = await this.rotate(now);
    }
    // A retiring key is kept until every token it signed has expired.
    const cutoff = new Date(now.getTime() - (this.accessTtl + 300) * 1000);
    const retired = await this.handle.db
      .update(signingKeys)
      .set({ status: 'retired', retiredAt: now })
      .where(and(eq(signingKeys.status, 'retiring'), lt(signingKeys.rotatedAt, cutoff)))
      .returning({ kid: signingKeys.kid });
    if (rotated || retired.length) await this.reload();
    return { rotated, retired: retired.map((r) => r.kid) };
  }

  /** Make a new signing key the active one now. */
  async rotate(now = new Date()): Promise<string> {
    const { privateKey, publicKey } = await generateKeyPair(ALG, { modulusLength: 2048, extractable: true });
    const privatePem = await exportPKCS8(privateKey);
    const publicPem = await exportSPKI(publicKey);
    const kid = `finfusion-auth-${now.toISOString().slice(0, 10)}-${this.crypto.randomToken(3)}`;
    await this.handle.db.transaction(async (tx) => {
      // Old first: the table allows one active key at a time.
      await tx.update(signingKeys).set({ status: 'retiring', rotatedAt: now }).where(eq(signingKeys.status, 'active'));
      await tx.insert(signingKeys).values({
        kid,
        privateKeyEnc: this.crypto.encrypt(privatePem),
        publicKeyPem: publicPem,
        status: 'active',
        createdAt: now,
      });
    });
    await this.reload();
    this.logger.log(`signing key rotated: now signing with ${kid}`);
    return kid;
  }

  /**
   * `ttlSeconds` overrides the default access-token lifetime. Used for step-up
   * tokens, which carry more authority than an ordinary session token and must
   * therefore expire much sooner — the point of re-authenticating is that the
   * proof is *recent*, and a step-up claim valid for an hour is not proof of
   * anything by the end of it.
   */
  async issueAccessToken(
    claims: AccessTokenClaims,
    ttlSeconds?: number,
  ): Promise<{ token: string; expiresIn: number }> {
    const ttl = ttlSeconds ?? this.accessTtl;
    const key = this.keys.get(this.activeKid)!;
    const token = await new SignJWT({
      tier: claims.tier,
      roles: claims.roles,
      sid: claims.sid,
      ...(claims.stepUp ? { stepUp: true } : {}),
    })
      .setProtectedHeader({ alg: ALG, kid: key.kid })
      .setSubject(claims.sub)
      .setIssuer(this.issuer)
      .setIssuedAt()
      .setExpirationTime(`${ttl}s`)
      .sign(key.privateKey);
    return { token, expiresIn: ttl };
  }

  async verifyAccessToken(token: string): Promise<JWTPayload> {
    const { kid } = decodeProtectedHeader(token);
    let key = this.keys.get(kid ?? ENV_KID);
    if (!key && kid) {
      // A key another instance made since this one last looked.
      await this.reload();
      key = this.keys.get(kid);
    }
    if (!key) throw new Error('Unknown signing key');
    const { payload } = await jwtVerify(token, key.publicKey, {
      algorithms: [ALG],
      issuer: this.issuer,
    });
    return payload;
  }

  /** Every key a live token may have been signed with, as a JWK Set (`/.well-known/jwks.json`). */
  async getJwks(): Promise<{ keys: JWK[] }> {
    const keys: JWK[] = [];
    for (const k of this.keys.values()) {
      if (k.status === 'retired') continue;
      keys.push({ ...(await exportJWK(k.publicKey)), use: 'sig', alg: ALG, kid: k.kid });
    }
    return { keys };
  }
}
