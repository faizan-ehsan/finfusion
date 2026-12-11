import { BadRequestException, Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequiresStepUp, Throttle, type AuthUser } from '@finfusion/platform';
import { TotpService } from './totp.service.js';
import { StepUpService } from './step-up.service.js';
import { RecoveryCodeService } from './recovery.service.js';
import { AuditService } from '../audit/audit.service.js';
import { StepUpDto, TotpConfirmDto } from '../identity/identity.dto.js';

@ApiTags('mfa')
@ApiBearerAuth()
@Controller('mfa/totp')
export class MfaController {
  constructor(
    private readonly totp: TotpService,
    private readonly recovery: RecoveryCodeService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Whether two-step sign-in is on for this account' })
  status(@CurrentUser() user: AuthUser): Promise<{ enabled: boolean }> {
    return this.totp.status(user.sub);
  }

  @Post('setup')
  @ApiOperation({ summary: 'Begin TOTP enrollment — returns secret + otpauth URI (show as QR)' })
  setup(@CurrentUser() user: AuthUser): Promise<{ secret: string; otpauthUri: string }> {
    return this.totp.setup(user.sub, user.sub);
  }

  @Post('confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Confirm TOTP with a code — enables MFA and returns ten one-time recovery codes, shown once' })
  confirm(@CurrentUser() user: AuthUser, @Body() dto: TotpConfirmDto): Promise<{ recoveryCodes: string[] }> {
    return this.totp.confirm(user.sub, dto.token);
  }

  @RequiresStepUp()
  @Post('disable')
  @HttpCode(204)
  @ApiOperation({ summary: 'Disable TOTP (requires step-up auth)' })
  async disable(@CurrentUser() user: AuthUser): Promise<void> {
    await this.totp.disable(user.sub);
  }

  @Get('recovery-codes')
  @ApiOperation({ summary: 'How many unused recovery codes this account has left' })
  async recoveryStatus(@CurrentUser() user: AuthUser): Promise<{ remaining: number; enabled: boolean }> {
    const status = await this.totp.status(user.sub);
    return { remaining: status.enabled ? await this.recovery.remaining(user.sub) : 0, enabled: status.enabled };
  }

  /** A new set replaces the old one, so it is gated like disabling 2FA is. */
  @RequiresStepUp()
  @Post('recovery-codes')
  @HttpCode(200)
  @ApiOperation({ summary: 'Make a new set of recovery codes (the old ones stop working; requires step-up)' })
  async regenerate(@CurrentUser() user: AuthUser): Promise<{ recoveryCodes: string[] }> {
    const status = await this.totp.status(user.sub);
    if (!status.enabled) throw new BadRequestException('Turn on two-step sign-in first');
    const recoveryCodes = await this.recovery.generate(user.sub);
    await this.audit.record({ userId: user.sub, action: 'recovery_codes_generated', outcome: 'success', detail: { count: recoveryCodes.length } });
    return { recoveryCodes };
  }
}

/**
 * Step-up re-authentication.
 *
 * Separate from the MFA enrollment routes because it is a different thing:
 * enrollment sets up a factor once, step-up exercises it to unlock one action.
 * The payments service refuses large or first-to-new-recipient sends with
 * `step_up_required`, and this is where the client goes to satisfy that.
 */
@ApiTags('mfa')
@ApiBearerAuth()
@Controller('auth/step-up')
export class StepUpController {
  constructor(private readonly stepUp: StepUpService) {}

  @Get()
  @ApiOperation({ summary: 'Which factor this account must present to step up' })
  challenge(@CurrentUser() user: AuthUser) {
    return this.stepUp.challenge(user.sub);
  }

  /**
   * Throttled to 5 attempts a minute: this endpoint checks a 6-digit code, and
   * an unthrottled 6-digit check is a million guesses away from being no check
   * at all.
   */
  @Post()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Exchange a TOTP code or password for a short-lived step-up token' })
  verify(@CurrentUser() user: AuthUser, @Body() dto: StepUpDto) {
    const sid = typeof user.sid === 'string' ? user.sid : user.sub;
    return this.stepUp.verify(user.sub, sid, dto);
  }
}
