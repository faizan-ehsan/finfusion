import {
  Injectable,
  Inject,
  Logger,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type AuthDb } from '../db/db.module.js';
import {
  users,
  credentials,
  devices,
  refreshFamilies,
  refreshTokens,
  sessions,
} from '../db/schema.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PasswordService } from '../crypto/password.service.js';
import { TokenService } from '../tokens/token.service.js';
import { OtpService } from '../otp/otp.service.js';
import { loadAuthEnv } from '../config/env.js';
import { rolesFor } from './roles.js';
import { TotpService } from '../mfa/totp.service.js';
import { RecoveryCodeService } from '../mfa/recovery.service.js';
import { AuditService } from '../audit/audit.service.js';
import { mfaChallenges } from '../db/schema.js';

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
  deviceFingerprint?: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

/**
 * What `POST /auth/login` answers instead of a session when the account has
 * two-factor sign-in on and the device is not trusted. The client finishes
 * with `POST /auth/login/mfa`.
 */
export interface MfaChallenge {
  mfaRequired: true;
  mfaToken: string;
  expiresIn: number;
  methods: Array<'totp' | 'recovery_code'>;
}

/** Wrong second factors allowed on one challenge before it is spent. */
export const MFA_MAX_ATTEMPTS = 5;

interface Identifier {
  email?: string;
  phone?: string;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly env = loadAuthEnv();

  /** An argon2 hash nobody knows the password to, verified against when the account does not exist. */
  private dummyHash: string | null = null;

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly crypto: CryptoService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly otp: OtpService,
    private readonly totp: TotpService,
    private readonly recovery: RecoveryCodeService,
    private readonly audit: AuditService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  private normalize(id: Identifier): Identifier {
    return {
      ...(id.email ? { email: id.email.trim().toLowerCase() } : {}),
      ...(id.phone ? { phone: id.phone.trim() } : {}),
    };
  }

  // --- Signup -------------------------------------------------------------
  async signup(
    input: Identifier & { password: string },
    meta: RequestMeta,
  ): Promise<{ userId: string; tokens: TokenPair }> {
    const id = this.normalize(input);
    const existing = await this.findByIdentifier(id);
    if (existing) throw new ConflictException('An account with these details already exists');

    const passwordHash = await this.passwords.hash(input.password);

    const userId = await this.db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({
          email: id.email ?? null,
          phone: id.phone ?? null,
          status: 'active',
          tier: 'tier0',
          antiPhishingCode: this.crypto.randomToken(4).slice(0, 6).toUpperCase(),
        })
        .returning({ id: users.id });
      const uid = user.id;
      await tx.insert(credentials).values({ userId: uid, passwordHash });
      return uid;
    });

    this.logger.log(`user registered: ${userId}`);
    await this.audit.record({ userId, action: 'signup', outcome: 'success', ip: meta.ip, userAgent: meta.userAgent });

    // Fire a verification OTP to the provided destination (best-effort).
    const dest = id.email ?? id.phone;
    if (dest) {
      await this.otp
        .issue({
          destination: dest,
          channel: id.email ? 'email' : 'sms',
          purpose: 'signup_verify',
          userId,
        })
        .catch((e: unknown) => this.logger.warn(`otp issue failed: ${String(e)}`));
    }

    const tokens = await this.startSession(userId, 'tier0', meta);
    return { userId, tokens };
  }

  // --- Login --------------------------------------------------------------
  async login(input: Identifier & { password: string }, meta: RequestMeta): Promise<TokenPair | MfaChallenge> {
    const id = this.normalize(input);
    const user = await this.findByIdentifier(id);
    const client = { ip: meta.ip, userAgent: meta.userAgent };
    if (!user) {
      // The same argon2 work as a real account, so the response time does not
      // say whether the address is registered (M01 §10 "security: brute-force").
      this.dummyHash ??= await this.passwords.hash(this.crypto.randomToken(16));
      await this.passwords.verify(this.dummyHash, input.password);
      await this.audit.record({ action: 'login', outcome: 'failure', ...client, detail: { reason: 'unknown_account' } });
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.record({ userId: user.id, action: 'login_locked', outcome: 'failure', ...client });
      throw new ForbiddenException('Account temporarily locked. Try again later.');
    }

    const [cred] = await this.db
      .select()
      .from(credentials)
      .where(eq(credentials.userId, user.id))
      .limit(1);
    const ok = cred ? await this.passwords.verify(cred.passwordHash, input.password) : false;

    if (!ok) {
      await this.registerFailedLogin(user.id, this.failuresSoFar(user));
      await this.audit.record({ userId: user.id, action: 'login', outcome: 'failure', ...client, detail: { reason: 'bad_password' } });
      throw new UnauthorizedException('Invalid credentials');
    }

    // Two-factor sign-in (M01 §1). Before the audit, a password alone opened a
    // session even with TOTP on, so the second factor guarded step-up and
    // nothing else. A trusted device ("remember this device") skips it.
    if (user.mfaEnabled && !(await this.isTrustedDevice(user.id, meta.deviceFingerprint))) {
      return this.issueMfaChallenge(user.id, meta);
    }

    await this.clearFailures(user);
    await this.audit.record({ userId: user.id, action: 'login', outcome: 'success', ...client, detail: { factor: 'password' } });
    return this.startSession(user.id, user.tier, meta);
  }

  /**
   * Finish a two-factor login: the challenge from `login()`, then the
   * authenticator code or one recovery code. Wrong codes count towards the same
   * lockout as wrong passwords — otherwise a stolen password would buy an
   * attacker unlimited guesses at six digits.
   */
  async completeMfaLogin(
    input: { mfaToken: string; code?: string; recoveryCode?: string; rememberDevice?: boolean },
    meta: RequestMeta,
  ): Promise<TokenPair> {
    if (!input.code && !input.recoveryCode) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Enter the code from your authenticator app or a recovery code');
    }
    const client = { ip: meta.ip, userAgent: meta.userAgent };
    const [challenge] = await this.db
      .select()
      .from(mfaChallenges)
      .where(eq(mfaChallenges.tokenHash, this.crypto.hmac(input.mfaToken)))
      .limit(1);
    if (!challenge || challenge.consumed || challenge.expiresAt <= new Date()) {
      throw new UnauthorizedException('This sign-in has expired. Enter your password again.');
    }
    const [user] = await this.db.select().from(users).where(eq(users.id, challenge.userId)).limit(1);
    if (!user) throw new UnauthorizedException('Invalid credentials');
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.record({ userId: user.id, action: 'login_locked', outcome: 'failure', ...client });
      throw new ForbiddenException('Account temporarily locked. Try again later.');
    }

    const ok = input.code
      ? await this.totp.verify(user.id, input.code)
      : await this.recovery.consume(user.id, input.recoveryCode!);
    const method = input.code ? 'totp' : 'recovery_code';

    if (!ok) {
      const attempts = challenge.attempts + 1;
      await this.db
        .update(mfaChallenges)
        .set({ attempts, consumed: attempts >= MFA_MAX_ATTEMPTS })
        .where(eq(mfaChallenges.id, challenge.id));
      await this.registerFailedLogin(user.id, this.failuresSoFar(user));
      await this.audit.record({ userId: user.id, action: 'mfa_verify', outcome: 'failure', ...client, detail: { method, attempts } });
      throw new UnauthorizedException('That code is not right');
    }

    // Spend the challenge first: a second request with the same token must fail
    // even if it races this one.
    const spent = await this.db
      .update(mfaChallenges)
      .set({ consumed: true })
      .where(and(eq(mfaChallenges.id, challenge.id), eq(mfaChallenges.consumed, false)))
      .returning({ id: mfaChallenges.id });
    if (spent.length === 0) throw new UnauthorizedException('This sign-in has expired. Enter your password again.');

    await this.clearFailures(user);
    if (method === 'recovery_code') {
      await this.audit.record({ userId: user.id, action: 'recovery_code_used', outcome: 'success', ...client, detail: { for: 'login' } });
    }
    await this.audit.record({ userId: user.id, action: 'mfa_verify', outcome: 'success', ...client, detail: { method } });
    await this.audit.record({ userId: user.id, action: 'login', outcome: 'success', ...client, detail: { factor: `password+${method}` } });

    // The device that passed the password step is the one being remembered —
    // not whatever the second request claims to be.
    const fingerprint = challenge.deviceFingerprint ?? meta.deviceFingerprint ?? undefined;
    const tokens = await this.startSession(user.id, user.tier, { ...meta, deviceFingerprint: fingerprint });
    if (input.rememberDevice && fingerprint) {
      await this.db
        .update(devices)
        .set({ trusted: true })
        .where(and(eq(devices.userId, user.id), eq(devices.fingerprint, fingerprint)));
      await this.audit.record({ userId: user.id, action: 'device_trusted', outcome: 'success', ...client, detail: { via: 'login' } });
    }
    return tokens;
  }

  private async issueMfaChallenge(userId: string, meta: RequestMeta): Promise<MfaChallenge> {
    const raw = this.crypto.randomToken();
    const ttl = this.env.MFA_CHALLENGE_TTL_SECONDS;
    await this.db.insert(mfaChallenges).values({
      userId,
      tokenHash: this.crypto.hmac(raw),
      deviceFingerprint: meta.deviceFingerprint ?? null,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
      expiresAt: new Date(Date.now() + ttl * 1000),
    });
    await this.audit.record({ userId, action: 'mfa_challenge', outcome: 'success', ip: meta.ip, userAgent: meta.userAgent });
    return { mfaRequired: true, mfaToken: raw, expiresIn: ttl, methods: ['totp', 'recovery_code'] };
  }

  private async isTrustedDevice(userId: string, fingerprint?: string): Promise<boolean> {
    if (!fingerprint) return false;
    const [d] = await this.db
      .select({ trusted: devices.trusted })
      .from(devices)
      .where(and(eq(devices.userId, userId), eq(devices.fingerprint, fingerprint)))
      .limit(1);
    return d?.trusted === true;
  }

  /**
   * Failures counted since the last lock. Once a lock has run out the count
   * starts again — without this, the first wrong password after a lockout
   * locked the account for another fifteen minutes.
   */
  private failuresSoFar(user: { failedLoginCount: number; lockedUntil: Date | null }): number {
    return user.lockedUntil && user.lockedUntil <= new Date() ? 0 : user.failedLoginCount;
  }

  private async clearFailures(user: { id: string; failedLoginCount: number; lockedUntil: Date | null }): Promise<void> {
    if (user.failedLoginCount > 0 || user.lockedUntil) {
      await this.db
        .update(users)
        .set({ failedLoginCount: 0, lockedUntil: null, updatedAt: new Date() })
        .where(eq(users.id, user.id));
    }
  }

  /** Start a session for a user who has proven identity with a passkey. */
  async passkeyLogin(userId: string, meta: RequestMeta): Promise<TokenPair> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new UnauthorizedException('Invalid credentials');
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.record({ userId: user.id, action: 'login_locked', outcome: 'failure', ip: meta.ip, userAgent: meta.userAgent });
      throw new ForbiddenException('Account temporarily locked. Try again later.');
    }
    await this.clearFailures(user);
    // A passkey is possession plus a local biometric or PIN — two factors in
    // one gesture, and phishing-resistant — so it does not ask for TOTP too.
    await this.audit.record({ userId: user.id, action: 'passkey_login', outcome: 'success', ip: meta.ip, userAgent: meta.userAgent });
    return this.startSession(user.id, user.tier, meta);
  }

  private async registerFailedLogin(userId: string, current: number): Promise<void> {
    const next = current + 1;
    const lock = next >= this.env.MAX_FAILED_LOGINS;
    if (lock) {
      await this.audit.record({ userId, action: 'login_locked', outcome: 'success', detail: { failures: next, minutes: this.env.LOCKOUT_MINUTES } });
    }
    await this.db
      .update(users)
      .set({
        failedLoginCount: next,
        ...(lock
          ? { lockedUntil: new Date(Date.now() + this.env.LOCKOUT_MINUTES * 60_000) }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
  }

  // --- Refresh (rotation + reuse detection) -------------------------------
  async refresh(rawToken: string, meta: RequestMeta): Promise<TokenPair> {
    const tokenHash = this.crypto.hmac(rawToken);
    const [row] = await this.db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);

    if (!row) throw new UnauthorizedException('Invalid refresh token');

    const [family] = await this.db
      .select()
      .from(refreshFamilies)
      .where(eq(refreshFamilies.id, row.familyId))
      .limit(1);

    if (!family || family.revoked) throw new UnauthorizedException('Session revoked');

    // Reuse detection: a used token being presented again = token theft.
    if (row.used) {
      await this.revokeFamily(row.familyId, 'refresh_token_reuse_detected');
      this.logger.warn(`refresh reuse detected; revoked family ${row.familyId}`);
      await this.audit.record({
        userId: row.userId,
        action: 'refresh_reuse_detected',
        outcome: 'failure',
        ip: meta.ip,
        userAgent: meta.userAgent,
        detail: { familyId: row.familyId },
      });
      throw new UnauthorizedException('Refresh token reuse detected — session revoked');
    }

    if (row.expiresAt <= new Date()) throw new UnauthorizedException('Refresh token expired');

    // Rotate: mark old used, issue a new one in the same family.
    const [sess] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.familyId, row.familyId))
      .limit(1);
    const [user] = await this.db.select().from(users).where(eq(users.id, row.userId)).limit(1);
    if (!user) throw new UnauthorizedException('Invalid refresh token');

    const newRaw = this.crypto.randomToken();
    const newHash = this.crypto.hmac(newRaw);
    const expiresAt = new Date(Date.now() + this.tokens.refreshTtlSeconds * 1000);

    const newTokenId = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(refreshTokens)
        .values({
          familyId: row.familyId,
          userId: row.userId,
          tokenHash: newHash,
          deviceId: row.deviceId ?? null,
          expiresAt,
        })
        .returning({ id: refreshTokens.id });
      await tx
        .update(refreshTokens)
        .set({ used: true, replacedById: inserted.id })
        .where(eq(refreshTokens.id, row.id));
      if (sess) {
        await tx.update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.id, sess.id));
      }
      return inserted.id;
    });
    void newTokenId;

    const access = await this.tokens.issueAccessToken({
      sub: user.id,
      tier: user.tier,
      roles: this.rolesFor(user.tier),
      sid: sess?.id ?? row.familyId,
    });
    void meta;
    return {
      accessToken: access.token,
      refreshToken: newRaw,
      tokenType: 'Bearer',
      expiresIn: access.expiresIn,
    };
  }

  // --- Password reset (via OTP) -------------------------------------------
  /** Anti-enumeration: always resolves. Sends a reset OTP only if the account exists. */
  async forgotPassword(email: string): Promise<void> {
    const norm = email.trim().toLowerCase();
    const user = await this.findByIdentifier({ email: norm });
    if (user) {
      await this.otp.issue({
        destination: norm,
        channel: 'email',
        purpose: 'password_reset',
        userId: user.id,
      });
    }
  }

  async resetPassword(email: string, code: string, newPassword: string): Promise<void> {
    const norm = email.trim().toLowerCase();
    const { userId } = await this.otp.verify({
      destination: norm,
      purpose: 'password_reset',
      code,
    });
    if (!userId) throw new UnauthorizedException('Invalid reset request');
    const passwordHash = await this.passwords.hash(newPassword);
    await this.db
      .update(credentials)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(credentials.userId, userId));
    // Revoke every session after a reset.
    await this.db
      .update(refreshFamilies)
      .set({ revoked: true, revokedReason: 'password_reset' })
      .where(eq(refreshFamilies.userId, userId));
    await this.db.update(sessions).set({ revoked: true }).where(eq(sessions.userId, userId));
    await this.audit.record({ userId, action: 'password_reset', outcome: 'success' });
  }

  // --- Change password ----------------------------------------------------
  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const [cred] = await this.db
      .select()
      .from(credentials)
      .where(eq(credentials.userId, userId))
      .limit(1);
    const ok = cred ? await this.passwords.verify(cred.passwordHash, currentPassword) : false;
    if (!ok) {
      await this.audit.record({ userId, action: 'password_changed', outcome: 'failure', detail: { reason: 'bad_current_password' } });
      throw new UnauthorizedException('Current password is incorrect');
    }
    const passwordHash = await this.passwords.hash(newPassword);
    await this.db
      .update(credentials)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(credentials.userId, userId));
    // Revoke all other sessions/families for safety after a password change.
    await this.db
      .update(refreshFamilies)
      .set({ revoked: true, revokedReason: 'password_changed' })
      .where(eq(refreshFamilies.userId, userId));
    await this.db.update(sessions).set({ revoked: true }).where(eq(sessions.userId, userId));
    await this.audit.record({ userId, action: 'password_changed', outcome: 'success' });
  }

  // --- Logout / sessions --------------------------------------------------
  async logout(userId: string, rawToken?: string): Promise<void> {
    if (rawToken) {
      const [row] = await this.db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, this.crypto.hmac(rawToken)))
        .limit(1);
      if (row && row.userId === userId) {
        await this.revokeFamily(row.familyId, 'user_logout');
        await this.audit.record({ userId, action: 'logout', outcome: 'success', detail: { scope: 'session' } });
        return;
      }
    }
    // Revoke everything for the user.
    await this.db
      .update(refreshFamilies)
      .set({ revoked: true, revokedReason: 'user_logout_all' })
      .where(eq(refreshFamilies.userId, userId));
    await this.db.update(sessions).set({ revoked: true }).where(eq(sessions.userId, userId));
    await this.audit.record({ userId, action: 'logout', outcome: 'success', detail: { scope: 'all' } });
  }

  async listSessions(userId: string): Promise<
    Array<{
      id: string;
      ip: string | null;
      userAgent: string | null;
      createdAt: Date;
      lastSeenAt: Date;
    }>
  > {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), eq(sessions.revoked, false)));
    return rows.map((r) => ({
      id: r.id,
      ip: r.ip,
      userAgent: r.userAgent,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
    }));
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const [sess] = await this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
      .limit(1);
    if (!sess) throw new NotFoundException('Session not found');
    await this.db.update(sessions).set({ revoked: true }).where(eq(sessions.id, sessionId));
    if (sess.familyId) await this.revokeFamily(sess.familyId, 'session_revoked_by_user');
    await this.audit.record({ userId, action: 'session_revoked', outcome: 'success', detail: { sessionId } });
  }

  // --- Internals ----------------------------------------------------------
  private rolesFor(tier: string): string[] {
    return rolesFor(tier);
  }

  private async findByIdentifier(id: Identifier) {
    if (id.email) {
      const [u] = await this.db.select().from(users).where(eq(users.email, id.email)).limit(1);
      return u ?? null;
    }
    if (id.phone) {
      const [u] = await this.db.select().from(users).where(eq(users.phone, id.phone)).limit(1);
      return u ?? null;
    }
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'email or phone is required');
  }

  private async upsertDevice(userId: string, fingerprint?: string): Promise<string | null> {
    if (!fingerprint) return null;
    const [existing] = await this.db
      .select()
      .from(devices)
      .where(and(eq(devices.userId, userId), eq(devices.fingerprint, fingerprint)))
      .limit(1);
    if (existing) {
      await this.db
        .update(devices)
        .set({ lastSeenAt: new Date() })
        .where(eq(devices.id, existing.id));
      return existing.id;
    }
    const [created] = await this.db
      .insert(devices)
      .values({ userId, fingerprint })
      .returning({ id: devices.id });
    return created.id;
  }

  private async startSession(userId: string, tier: string, meta: RequestMeta): Promise<TokenPair> {
    const deviceId = await this.upsertDevice(userId, meta.deviceFingerprint);
    const rawRefresh = this.crypto.randomToken();
    const refreshHash = this.crypto.hmac(rawRefresh);
    const expiresAt = new Date(Date.now() + this.tokens.refreshTtlSeconds * 1000);

    const sessionId = await this.db.transaction(async (tx) => {
      const [family] = await tx
        .insert(refreshFamilies)
        .values({ userId })
        .returning({ id: refreshFamilies.id });
      const [session] = await tx
        .insert(sessions)
        .values({
          userId,
          familyId: family.id,
          deviceId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        })
        .returning({ id: sessions.id });
      await tx.insert(refreshTokens).values({
        familyId: family.id,
        userId,
        tokenHash: refreshHash,
        deviceId,
        expiresAt,
      });
      return session.id;
    });

    const access = await this.tokens.issueAccessToken({
      sub: userId,
      tier,
      roles: this.rolesFor(tier),
      sid: sessionId,
    });
    return {
      accessToken: access.token,
      refreshToken: rawRefresh,
      tokenType: 'Bearer',
      expiresIn: access.expiresIn,
    };
  }

  private async revokeFamily(familyId: string, reason: string): Promise<void> {
    await this.db
      .update(refreshFamilies)
      .set({ revoked: true, revokedReason: reason })
      .where(eq(refreshFamilies.id, familyId));
    await this.db.update(sessions).set({ revoked: true }).where(eq(sessions.familyId, familyId));
  }
}
