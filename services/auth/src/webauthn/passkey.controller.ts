import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { IsEmail, IsObject } from 'class-validator';
import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import { Public, CurrentUser, RequiresStepUp, type AuthUser } from '@finfusion/platform';
import { WebauthnService } from './webauthn.service.js';
import { AuthService } from '../auth/auth.service.js';
import { PasskeyVerifyDto } from '../identity/identity.dto.js';
import { wholeList } from '@finfusion/dto';

export class PasskeyLoginOptionsDto {
  @IsEmail()
  email!: string;
}

export class PasskeyLoginVerifyDto {
  @IsEmail()
  email!: string;

  @IsObject()
  response!: Record<string, unknown>;
}

@ApiTags('passkeys')
@ApiBearerAuth()
@Controller('passkeys')
export class PasskeyController {
  constructor(
    private readonly webauthn: WebauthnService,
    private readonly auth: AuthService,
  ) {}

  @Public()
  @Post('login/options')
  @ApiOperation({ summary: 'Passwordless sign-in: get WebAuthn options for an email' })
  loginOptions(@Body() dto: PasskeyLoginOptionsDto) {
    return this.webauthn.loginOptions(dto.email);
  }

  @Public()
  @Post('login/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Passwordless sign-in: verify assertion and start a session' })
  async loginVerify(@Body() dto: PasskeyLoginVerifyDto, @Req() req: Request) {
    const userId = await this.webauthn.verifyLogin(
      dto.email,
      dto.response as unknown as AuthenticationResponseJSON,
    );
    return this.auth.passkeyLogin(userId, {
      ip: req.ip,
      userAgent: req.header('user-agent') ?? undefined,
    });
  }

  @Post('register/options')
  @ApiOperation({ summary: 'Get WebAuthn registration options for a new passkey' })
  registerOptions(@CurrentUser() user: AuthUser) {
    return this.webauthn.registrationOptions(user.sub, user.sub);
  }

  @Post('register/verify')
  @HttpCode(204)
  @ApiOperation({ summary: 'Verify and store a newly registered passkey' })
  async registerVerify(
    @CurrentUser() user: AuthUser,
    @Body() dto: PasskeyVerifyDto,
  ): Promise<void> {
    await this.webauthn.verifyRegistration(
      user.sub,
      dto.response as unknown as RegistrationResponseJSON,
    );
  }

  @Post('auth/options')
  @ApiOperation({ summary: 'Get WebAuthn authentication options' })
  authOptions(@CurrentUser() user: AuthUser) {
    return this.webauthn.authenticationOptions(user.sub);
  }

  @Post('auth/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify a passkey authentication assertion' })
  async authVerify(
    @CurrentUser() user: AuthUser,
    @Body() dto: PasskeyVerifyDto,
  ): Promise<{ verified: boolean }> {
    const verified = await this.webauthn.verifyAuthentication(
      user.sub,
      dto.response as unknown as AuthenticationResponseJSON,
    );
    return { verified };
  }

  @Get()
  @ApiOperation({ summary: 'List the user registered passkeys' })
  async list(@CurrentUser() user: AuthUser) {
    return wholeList(await this.webauthn.listForUser(user.sub));
  }

  /** Taking a sign-in factor off the account is gated like disabling 2FA is. */
  @RequiresStepUp()
  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove one of your passkeys (requires step-up)' })
  async remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.webauthn.remove(user.sub, id);
  }
}
