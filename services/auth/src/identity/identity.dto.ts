import {
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';

export class OtpRequestDto {
  @IsString()
  @MaxLength(320)
  destination!: string;

  @IsIn(['email', 'sms'])
  channel!: 'email' | 'sms';

  @IsIn(['signup_verify', 'login_2fa', 'password_reset', 'step_up'])
  purpose!: 'signup_verify' | 'login_2fa' | 'password_reset' | 'step_up';
}

export class OtpVerifyDto {
  @IsString()
  @MaxLength(320)
  destination!: string;

  @IsIn(['signup_verify', 'login_2fa', 'password_reset', 'step_up'])
  purpose!: 'signup_verify' | 'login_2fa' | 'password_reset' | 'step_up';

  @IsString()
  @Length(6, 6)
  code!: string;
}

export class TotpConfirmDto {
  @IsString()
  @Length(6, 6)
  token!: string;
}

/**
 * Step-up proof. Exactly one of these is required, decided by the server from
 * whether the account has MFA enabled — the client does not get to pick the
 * weaker factor.
 */
export class StepUpDto {
  @IsOptional()
  @IsString()
  @Length(6, 6)
  totp?: string;

  @IsOptional()
  @IsString()
  @Length(8, 200)
  password?: string;

  /** A one-time recovery code (`ABCD-EFGH`), in place of the TOTP code. */
  @IsOptional()
  @IsString()
  @Length(8, 12)
  recoveryCode?: string;
}

/**
 * The second half of a login that needed a second factor: the challenge token
 * `POST /auth/login` returned, and either the authenticator code or a recovery code.
 */
export class LoginMfaDto {
  @IsString()
  @Length(20, 200)
  mfaToken!: string;

  @IsOptional()
  @IsString()
  @Length(6, 6)
  code?: string;

  @IsOptional()
  @IsString()
  @Length(8, 12)
  recoveryCode?: string;

  /** Trust this device, so the next login from it skips the second factor ("remember this device"). */
  @IsOptional()
  @IsBoolean()
  rememberDevice?: boolean;
}

export class PasskeyVerifyDto {
  @IsObject()
  response!: Record<string, unknown>;
}

export class TrustDeviceDto {
  @IsBoolean()
  trusted!: boolean;
}

export class AntiPhishingDto {
  @IsString()
  @Length(3, 16)
  code!: string;
}
