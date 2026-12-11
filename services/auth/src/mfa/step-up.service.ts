import { BadRequestException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { credentials, users } from '../db/schema.js';
import { PasswordService } from '../crypto/password.service.js';
import { TokenService } from '../tokens/token.service.js';
import { TotpService } from './totp.service.js';
import { rolesFor } from '../auth/roles.js';
import { RecoveryCodeService } from './recovery.service.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Step-up authentication.
 *
 * A step-up token is an ordinary access token carrying `stepUp: true`, issued
 * only after the user proves possession *again*, and expiring in five minutes.
 * Services gate sensitive operations on that claim — `@RequiresStepUp()` for
 * always-sensitive routes, and dynamically in the payments service for large or
 * first-to-a-new-recipient sends.
 *
 * Five minutes rather than the normal access-token lifetime because the claim's
 * whole value is that the proof is *recent*. Long-lived step-up is the security
 * equivalent of leaving the safe open because you unlocked it this morning.
 */
export const STEP_UP_TTL_SECONDS = 300;

@Injectable()
export class StepUpService {
  private readonly logger = new Logger(StepUpService.name);

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly totp: TotpService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly recovery: RecoveryCodeService,
    private readonly audit: AuditService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** What the client must supply to step up — so the UI can ask for the right thing. */
  async challenge(userId: string): Promise<{ method: 'totp' | 'password' }> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new UnauthorizedException('Unknown user');
    return { method: user.mfaEnabled ? 'totp' : 'password' };
  }

  async verify(
    userId: string,
    sid: string,
    input: { totp?: string; password?: string; recoveryCode?: string },
  ): Promise<{ accessToken: string; expiresIn: number; method: 'totp' | 'password' }> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new UnauthorizedException('Unknown user');

    const method: 'totp' | 'password' = user.mfaEnabled ? 'totp' : 'password';

    if (method === 'totp') {
      // No password fallback when TOTP is enabled: accepting either factor would
      // reduce two-factor security to one-factor at the exact moment it matters.
      // A recovery code *is* the second factor — the one kept on paper — so it
      // is accepted in place of the app's code, once.
      if (!input.totp && !input.recoveryCode) throw new BadRequestException('A TOTP code is required');
      const ok = input.totp
        ? await this.totp.verify(userId, input.totp)
        : await this.recovery.consume(userId, input.recoveryCode!);
      if (!ok) {
        await this.audit.record({ userId, action: 'step_up', outcome: 'failure', detail: { method } });
        throw new UnauthorizedException('Invalid code');
      }
      if (!input.totp) await this.audit.record({ userId, action: 'recovery_code_used', outcome: 'success', detail: { for: 'step_up' } });
    } else {
      if (!input.password) throw new BadRequestException('Your password is required');
      const [cred] = await this.db
        .select()
        .from(credentials)
        .where(eq(credentials.userId, userId))
        .limit(1);
      const ok = cred ? await this.passwords.verify(cred.passwordHash, input.password) : false;
      if (!ok) {
        await this.audit.record({ userId, action: 'step_up', outcome: 'failure', detail: { method } });
        throw new UnauthorizedException('Incorrect password');
      }
    }
    await this.audit.record({ userId, action: 'step_up', outcome: 'success', detail: { method } });

    const { token, expiresIn } = await this.tokens.issueAccessToken(
      {
        sub: userId,
        tier: user.tier,
        // Step-up must not be a privilege-escalation path: the roles and tier on
        // the new token are exactly the ones the session already had.
        roles: rolesFor(user.tier),
        sid,
        stepUp: true,
      },
      STEP_UP_TTL_SECONDS,
    );

    this.logger.log(`step-up granted for ${userId} via ${method}`);
    return { accessToken: token, expiresIn, method };
  }
}
