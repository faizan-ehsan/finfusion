import { Injectable, Inject, BadRequestException, ConflictException } from '@nestjs/common';
import { authenticator } from 'otplib';
import { eq } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { totpSecrets, users } from '../db/schema.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { loadAuthEnv } from '../config/env.js';
import { RecoveryCodeService } from './recovery.service.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Time-based one-time password (RFC 6238) via otplib. Secrets are stored
 * AES-256-GCM encrypted at rest. TOTP is a required second factor on sensitive
 * operations (withdrawals, API-key creation, admin login) once enabled.
 */
@Injectable()
export class TotpService {
  private readonly env = loadAuthEnv();

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly crypto: CryptoService,
    private readonly recovery: RecoveryCodeService,
    private readonly audit: AuditService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Begin enrollment: returns a secret + otpauth URI for the authenticator app. */
  async setup(userId: string, accountLabel: string): Promise<{ secret: string; otpauthUri: string }> {
    const [existing] = await this.db
      .select()
      .from(totpSecrets)
      .where(eq(totpSecrets.userId, userId))
      .limit(1);
    if (existing?.confirmed) throw new ConflictException('TOTP is already enabled');

    const secret = authenticator.generateSecret();
    const secretEnc = this.crypto.encrypt(secret);

    if (existing) {
      await this.db
        .update(totpSecrets)
        .set({ secretEnc, confirmed: false })
        .where(eq(totpSecrets.userId, userId));
    } else {
      await this.db.insert(totpSecrets).values({ userId, secretEnc });
    }

    const otpauthUri = authenticator.keyuri(accountLabel, this.env.ISSUER, secret);
    return { secret, otpauthUri };
  }

  /**
   * Confirm enrollment with a code; enables MFA on the account and returns the
   * ten recovery codes — the only time they are ever shown (M01 §2).
   */
  async confirm(userId: string, token: string): Promise<{ recoveryCodes: string[] }> {
    const secret = await this.loadSecret(userId);
    if (!authenticator.verify({ token, secret })) {
      await this.audit.record({ userId, action: 'totp_enabled', outcome: 'failure', detail: { reason: 'invalid_code' } });
      throw new BadRequestException('Invalid code');
    }
    await this.db.update(totpSecrets).set({ confirmed: true }).where(eq(totpSecrets.userId, userId));
    await this.db.update(users).set({ mfaEnabled: true }).where(eq(users.id, userId));
    const recoveryCodes = await this.recovery.generate(userId);
    await this.audit.record({ userId, action: 'totp_enabled', outcome: 'success' });
    await this.audit.record({ userId, action: 'recovery_codes_generated', outcome: 'success', detail: { count: recoveryCodes.length } });
    return { recoveryCodes };
  }

  /** Verify a code against a confirmed secret (for login 2FA / step-up). */
  async verify(userId: string, token: string): Promise<boolean> {
    const [row] = await this.db
      .select()
      .from(totpSecrets)
      .where(eq(totpSecrets.userId, userId))
      .limit(1);
    if (!row?.confirmed) return false;
    return authenticator.verify({ token, secret: this.crypto.decrypt(row.secretEnc) });
  }

  async status(userId: string): Promise<{ enabled: boolean }> {
    const [row] = await this.db
      .select({ confirmed: totpSecrets.confirmed })
      .from(totpSecrets)
      .where(eq(totpSecrets.userId, userId))
      .limit(1);
    return { enabled: row?.confirmed === true };
  }

  async disable(userId: string): Promise<void> {
    await this.db.delete(totpSecrets).where(eq(totpSecrets.userId, userId));
    await this.db.update(users).set({ mfaEnabled: false }).where(eq(users.id, userId));
    // Recovery codes belong to the enrolment: with TOTP gone they would be a
    // second factor for nothing — or, worse, still work after a re-enrolment.
    await this.recovery.clear(userId);
    await this.audit.record({ userId, action: 'totp_disabled', outcome: 'success' });
  }

  private async loadSecret(userId: string): Promise<string> {
    const [row] = await this.db
      .select()
      .from(totpSecrets)
      .where(eq(totpSecrets.userId, userId))
      .limit(1);
    if (!row) throw new BadRequestException('Start TOTP setup first');
    return this.crypto.decrypt(row.secretEnc);
  }
}
