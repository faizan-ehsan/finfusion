import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public, CurrentUser, Throttle, type AuthUser } from '@finfusion/platform';
import { AuthService, type RequestMeta } from './auth.service.js';
import { limitedList, wholeList } from '@finfusion/dto';
import { LoginMfaDto } from '../identity/identity.dto.js';
import { AuditService } from '../audit/audit.service.js';
import {
  SignupDto,
  LoginDto,
  RefreshDto,
  LogoutDto,
  ChangePasswordDto,
  ForgotPasswordDto,
  ResetPasswordDto,
} from './auth.dto.js';

function meta(req: Request, deviceFingerprint?: string): RequestMeta {
  return {
    ip: req.ip,
    userAgent: req.header('user-agent') ?? undefined,
    ...(deviceFingerprint ? { deviceFingerprint } : {}),
  };
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  /** The account's own security activity — sign-ins, failures, factor changes (M01 audit log). */
  @ApiBearerAuth()
  @Get('security/activity')
  @ApiOperation({ summary: 'Recent security activity on this account, newest first' })
  async activity(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return limitedList(await this.audit.forUser(user.sub, n), n);
  }

  @Public()
  @Post('signup')
  @ApiOperation({ summary: 'Create an account and start a session' })
  async signup(@Body() dto: SignupDto, @Req() req: Request) {
    return this.auth.signup(
      { email: dto.email, phone: dto.phone, password: dto.password },
      meta(req, dto.deviceFingerprint),
    );
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Authenticate: a token pair, or `{ mfaRequired, mfaToken }` when the account has two-factor sign-in on and the device is not trusted',
  })
  async login(@Body() dto: LoginDto, @Req() req: Request) {
    return this.auth.login(
      { email: dto.email, phone: dto.phone, password: dto.password },
      meta(req, dto.deviceFingerprint),
    );
  }

  /**
   * Throttled like step-up: it checks six digits, and six digits without a
   * throttle is a million requests from being no check at all.
   */
  @Public()
  @Post('login/mfa')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Finish a two-factor login with the authenticator code or a recovery code' })
  async loginMfa(@Body() dto: LoginMfaDto, @Req() req: Request) {
    return this.auth.completeMfaLogin(dto, meta(req));
  }

  @Public()
  @Post('refresh')
  @ApiOperation({ summary: 'Rotate a refresh token (reuse is detected and revokes the session)' })
  async refresh(@Body() dto: RefreshDto, @Req() req: Request) {
    return this.auth.refresh(dto.refreshToken, meta(req));
  }

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke the current session (or all sessions)' })
  async logout(@CurrentUser() user: AuthUser, @Body() dto: LogoutDto) {
    await this.auth.logout(user.sub, dto.refreshToken);
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(202)
  @ApiOperation({ summary: 'Request a password-reset code (anti-enumeration)' })
  async forgotPassword(@Body() dto: ForgotPasswordDto): Promise<{ status: string }> {
    await this.auth.forgotPassword(dto.email);
    return { status: 'sent' };
  }

  @Public()
  @Post('reset-password')
  @HttpCode(204)
  @ApiOperation({ summary: 'Reset password using the emailed code' })
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    await this.auth.resetPassword(dto.email, dto.code, dto.newPassword);
  }

  @ApiBearerAuth()
  @Post('change-password')
  @HttpCode(204)
  @ApiOperation({ summary: 'Change password (revokes other sessions)' })
  async changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto): Promise<void> {
    await this.auth.changePassword(user.sub, dto.currentPassword, dto.newPassword);
  }

  @ApiBearerAuth()
  @Get('sessions')
  @ApiOperation({ summary: 'List active sessions/devices for the current user' })
  async sessions(@CurrentUser() user: AuthUser) {
    return wholeList(await this.auth.listSessions(user.sub));
  }

  @ApiBearerAuth()
  @Delete('sessions/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke a specific session' })
  async revokeSession(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.auth.revokeSession(user.sub, id);
  }
}
