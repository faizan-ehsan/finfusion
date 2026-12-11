import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, eq, lt, or, sql } from 'drizzle-orm';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type AuthDb } from '../db/db.module.js';
import { mfaChallenges, otpChallenges } from '../db/schema.js';
import { loadAuthEnv } from '../config/env.js';
import { TokenService } from '../tokens/token.service.js';
import { AuditService } from '../audit/audit.service.js';

const LEADER_LOCK_KEY = 0x0101_0001;

/** Kept a day past expiry, so a support question about "the code I was sent" can still be answered. */
const GRACE = sql`interval '1 day'`;

/**
 * The auth service's background work (M01 §4 "Background jobs: JWKS rotation,
 * OTP expiry cleanup"), neither of which existed before the Phase 0–7 audit:
 *
 *  - **expired OTP and MFA challenges are deleted** a day after they stop
 *    working — the tables only ever grew;
 *  - **the signing key rotates** when it is older than `JWT_KEY_ROTATION_DAYS`,
 *    and old keys leave the JWKS once their last token has expired.
 *
 * One instance does it at a time (a session-level advisory lock taken and
 * released on the same connection, as every other job here does).
 */
@Injectable()
export class AuthMaintenanceJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthMaintenanceJob.name);
  private readonly env = loadAuthEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    if (!this.env.AUTH_JOBS_ENABLED) return;
    this.timer = setInterval(() => void this.tick(), this.env.AUTH_JOB_TICK_MS);
    this.timer.unref?.();
    // Once soon after start, so a machine that was off for a month rotates now.
    setTimeout(() => void this.tick(), 5_000).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()): Promise<{ otps: number; mfa: number; rotated: string | null; retired: string[] } | null> {
    if (this.running) return null;
    this.running = true;
    let holdsLock = false;
    try {
      holdsLock = await this.lock.tryAcquire();
      if (!holdsLock) return null;
      return await this.runOnce(now);
    } catch (e) {
      this.logger.warn(`auth maintenance failed: ${(e as Error).message}`);
      return null;
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  /** The work itself, without the leader lock — what the tests drive. */
  async runOnce(now = new Date()): Promise<{ otps: number; mfa: number; rotated: string | null; retired: string[] }> {
    const otps = await this.handle.db
      .delete(otpChallenges)
      .where(
        or(
          lt(otpChallenges.expiresAt, sql`${now.toISOString()}::timestamptz - ${GRACE}`),
          and(eq(otpChallenges.consumed, true), lt(otpChallenges.createdAt, sql`${now.toISOString()}::timestamptz - ${GRACE}`)),
        ),
      )
      .returning({ id: otpChallenges.id });
    const mfa = await this.handle.db
      .delete(mfaChallenges)
      .where(lt(mfaChallenges.expiresAt, sql`${now.toISOString()}::timestamptz - ${GRACE}`))
      .returning({ id: mfaChallenges.id });
    const keys = await this.tokens.rotateIfDue(now);
    if (keys.rotated) {
      await this.audit.record({ action: 'signing_key_rotated', outcome: 'success', detail: { kid: keys.rotated, retired: keys.retired } });
    }
    if (otps.length || mfa.length || keys.rotated || keys.retired.length) {
      this.logger.log(
        `auth maintenance: ${otps.length} OTPs and ${mfa.length} MFA challenges removed` +
          (keys.rotated ? `; signing key rotated to ${keys.rotated}` : '') +
          (keys.retired.length ? `; retired ${keys.retired.join(', ')}` : ''),
      );
    }
    return { otps: otps.length, mfa: mfa.length, ...keys };
  }
}
