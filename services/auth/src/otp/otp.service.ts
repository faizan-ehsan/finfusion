import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { and, eq, desc } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { otpChallenges, users } from '../db/schema.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { NotificationPort } from '../notify/notification.port.js';
import { loadAuthEnv } from '../config/env.js';

type Channel = 'email' | 'sms';
type Purpose = 'signup_verify' | 'login_2fa' | 'password_reset' | 'step_up';

@Injectable()
export class OtpService {
  private readonly env = loadAuthEnv();

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly crypto: CryptoService,
    private readonly notifications: NotificationPort,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Issue an OTP to a destination for a purpose. Returns nothing (code is delivered). */
  async issue(params: {
    destination: string;
    channel: Channel;
    purpose: Purpose;
    userId?: string;
  }): Promise<void> {
    const code = this.crypto.randomOtp(6);
    const codeHash = this.crypto.hmac(`${params.purpose}:${params.destination}:${code}`);
    const expiresAt = new Date(Date.now() + this.env.OTP_TTL_SECONDS * 1000);

    await this.db.insert(otpChallenges).values({
      userId: params.userId ?? null,
      destination: params.destination,
      channel: params.channel,
      purpose: params.purpose,
      codeHash,
      expiresAt,
    });

    // The account's anti-phishing code goes in every message (M01 §1): a code
    // email that does not carry it did not come from FinFusion.
    let antiPhishingCode: string | null = null;
    if (params.userId) {
      const [u] = await this.db
        .select({ code: users.antiPhishingCode })
        .from(users)
        .where(eq(users.id, params.userId))
        .limit(1);
      antiPhishingCode = u?.code ?? null;
    }

    await this.notifications.sendOtp({
      destination: params.destination,
      channel: params.channel,
      code,
      purpose: params.purpose,
      antiPhishingCode,
    });
  }

  /**
   * Verify the latest unconsumed OTP for (destination, purpose). Enforces
   * expiry and a per-challenge attempt cap. Returns the linked userId if any.
   */
  async verify(params: {
    destination: string;
    purpose: Purpose;
    code: string;
  }): Promise<{ userId: string | null; channel: Channel }> {
    const [challenge] = await this.db
      .select()
      .from(otpChallenges)
      .where(
        and(
          eq(otpChallenges.destination, params.destination),
          eq(otpChallenges.purpose, params.purpose),
          eq(otpChallenges.consumed, false),
        ),
      )
      .orderBy(desc(otpChallenges.createdAt))
      .limit(1);

    if (!challenge) throw new BadRequestException('No active code — request a new one');
    if (challenge.expiresAt <= new Date()) throw new BadRequestException('Code expired');
    if (challenge.attempts >= this.env.OTP_MAX_ATTEMPTS) {
      throw new BadRequestException('Too many attempts — request a new code');
    }

    const expected = this.crypto.hmac(`${params.purpose}:${params.destination}:${params.code}`);
    const ok = this.crypto.hmacEquals(expected, challenge.codeHash);

    if (!ok) {
      await this.db
        .update(otpChallenges)
        .set({ attempts: challenge.attempts + 1 })
        .where(eq(otpChallenges.id, challenge.id));
      throw new BadRequestException('Incorrect code');
    }

    await this.db
      .update(otpChallenges)
      .set({ consumed: true })
      .where(eq(otpChallenges.id, challenge.id));

    return { userId: challenge.userId, channel: challenge.channel };
  }

  /** Mark a destination verified on the user record (email/phone). */
  async markVerified(userId: string, channel: Channel): Promise<void> {
    await this.db
      .update(users)
      .set(channel === 'email' ? { emailVerified: true } : { phoneVerified: true })
      .where(eq(users.id, userId));
  }
}
