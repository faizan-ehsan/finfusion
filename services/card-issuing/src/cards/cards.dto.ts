import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export const CARD_TYPES = ['virtual', 'disposable', 'physical'] as const;
export const CARD_SCHEMES = ['visa', 'mastercard'] as const;
export const CHANNELS = ['online', 'pos', 'atm', 'contactless'] as const;
export const LIMIT_WINDOWS = ['daily', 'monthly'] as const;

/** The art choices the UI offers. Cosmetic, but validated so the UI cannot 404. */
export const CARD_ART = ['graphite', 'aurora', 'sunset', 'ocean', 'forest'] as const;

export class CreateCardDto {
  @ApiProperty({ enum: CARD_TYPES })
  @IsIn(CARD_TYPES)
  type!: (typeof CARD_TYPES)[number];

  @ApiProperty({ example: 'USD', description: 'Fiat only — see the service README.' })
  @IsString()
  @Matches(/^[A-Z]{3}$/, { message: 'asset must be a three-letter fiat code' })
  asset!: string;

  @ApiPropertyOptional({ enum: CARD_SCHEMES })
  @IsOptional()
  @IsIn(CARD_SCHEMES)
  scheme?: (typeof CARD_SCHEMES)[number];

  @ApiPropertyOptional({ enum: CARD_ART })
  @IsOptional()
  @IsIn(CARD_ART)
  artKey?: (typeof CARD_ART)[number];

  @ApiPropertyOptional({ example: 'Subscriptions' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  label?: string;

  /**
   * Locks the card to one simulated merchant. Validated against `sim_merchants`
   * in the service — a lock to a merchant that does not exist is a card that can
   * never be used, which is worse than a rejected request.
   */
  @ApiPropertyOptional({ example: 'mrc-streamly' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  merchantLock?: string;
}

export class RevealDto {
  /**
   * Present so the DTO exists and the route has a documented body, even though
   * the real gate is the step-up claim on the token. Left optional deliberately:
   * requiring a field here would imply the field is what protects the PAN.
   */
  @ApiPropertyOptional({ description: 'Unused. The step-up token is the gate.' })
  @IsOptional()
  @IsString()
  reason?: string;
}

export class SetPinDto {
  @ApiProperty({ example: '1234' })
  @IsString()
  @Matches(/^[0-9]{4}$/, { message: 'PIN must be four digits' })
  pin!: string;
}

export class ControlsDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() online?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() pos?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() atm?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() contactless?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() international?: boolean;

  @ApiPropertyOptional({ type: [String], example: ['7995'] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @Matches(/^[0-9]{4}$/, { each: true, message: 'each MCC must be four digits' })
  blockedMccs?: string[];
}

export class LimitDto {
  @ApiProperty({ enum: LIMIT_WINDOWS })
  @IsIn(LIMIT_WINDOWS)
  window!: (typeof LIMIT_WINDOWS)[number];

  @ApiPropertyOptional({ example: '5411', description: 'Omit for an all-spend limit.' })
  @IsOptional()
  @Matches(/^[0-9]{4}$/)
  mcc?: string;

  /**
   * Major units as a decimal string, like every money field on the wire
   * (ADR-006). Never a JS number.
   */
  @ApiProperty({ example: '500.00' })
  @Matches(/^\d+(\.\d{1,8})?$/, { message: 'amount must be a decimal string' })
  amount!: string;
}

export class SetLimitsDto {
  @ApiProperty({ type: [LimitDto] })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => LimitDto)
  limits!: LimitDto[];
}

export class OrderPhysicalDto {
  @ApiProperty({ example: 'Ayesha Khan' })
  @IsString()
  @Length(2, 80)
  recipientName!: string;

  @ApiProperty({ example: '12 Jinnah Avenue' })
  @IsString()
  @Length(3, 120)
  line1!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  line2?: string;

  @ApiProperty({ example: 'Islamabad' })
  @IsString()
  @Length(2, 80)
  city!: string;

  @ApiProperty({ example: '44000' })
  @IsString()
  @Length(3, 12)
  postcode!: string;

  @ApiProperty({ example: 'PK' })
  @Matches(/^[A-Z]{2}$/, { message: 'country must be an ISO-3166 alpha-2 code' })
  country!: string;
}

// --- Network simulator -------------------------------------------------------

export class AuthorizeDto {
  @ApiProperty({ description: 'The network token, not the card id.' })
  @IsString()
  @MinLength(8)
  token!: string;

  @ApiProperty({ example: 'mrc-daily-grocer' })
  @IsString()
  @MaxLength(64)
  merchantId!: string;

  @ApiProperty({ example: '42.50' })
  @Matches(/^\d+(\.\d{1,8})?$/, { message: 'amount must be a decimal string' })
  amount!: string;

  @ApiProperty({ example: 'USD' })
  @Matches(/^[A-Z]{3}$/)
  asset!: string;

  @ApiProperty({ enum: CHANNELS })
  @IsIn(CHANNELS)
  channel!: (typeof CHANNELS)[number];
}

export class CaptureDto {
  @ApiProperty()
  @IsString()
  authorizationId!: string;

  @ApiPropertyOptional({ description: 'Omit to capture the full remaining amount.' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,8})?$/)
  amount?: string;
}

export class VoidDto {
  @ApiProperty()
  @IsString()
  authorizationId!: string;
}

export class RefundDto {
  @ApiProperty()
  @IsString()
  captureId!: string;

  @ApiPropertyOptional({ description: 'Omit to refund the full capture.' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,8})?$/)
  amount?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class ChargebackDto {
  @ApiProperty()
  @IsString()
  captureId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d+(\.\d{1,8})?$/)
  amount?: string;

  @ApiProperty({ example: '10.4', description: 'Card-network reason code.' })
  @IsString()
  @MaxLength(10)
  reasonCode!: string;

  @ApiProperty({ example: 'Other fraud — card absent environment' })
  @IsString()
  @Length(3, 200)
  reason!: string;
}

/**
 * Answer a challenge: approve with the code, or deny.
 *
 * `decision` added in P5.11. The screens docs give the challenge screen approve
 * *and* deny and a `denied` state; the only way out before was to leave the page
 * and let the challenge expire, which left a live challenge behind for a
 * purchase the cardholder had just said was not theirs. Deny needs no code — the
 * person who knows the code is the one saying no — and the decision defaults to
 * `approve` so every existing client keeps working unchanged.
 */
export class ThreeDsVerifyDto {
  @ApiProperty()
  @IsString()
  challengeId!: string;

  @ApiPropertyOptional({ enum: ['approve', 'deny'], default: 'approve' })
  @IsOptional()
  @IsIn(['approve', 'deny'])
  decision?: 'approve' | 'deny';

  @ApiPropertyOptional({ example: '482913', description: 'Required to approve; ignored when denying.' })
  @ValidateIf((o: ThreeDsVerifyDto) => (o.decision ?? 'approve') === 'approve')
  @IsString()
  @Matches(/^[0-9]{6}$/, { message: 'the code is six digits' })
  code?: string;
}

/**
 * `POST /3ds/challenge` — named in P05 §API and M05 §8, missing until P5.11.
 *
 * Issues a fresh challenge for an authorization that is waiting on one: the
 * "send me a new code" of every issuer's 3-D Secure page, and what a
 * push-opened challenge screen calls to load itself. Codes are stored only as
 * hashes, so there is no "fetch" — only "issue again".
 */
export class ThreeDsChallengeDto {
  @ApiProperty()
  @IsUUID()
  authorizationId!: string;
}

export const WALLETS = ['apple_pay', 'google_pay'] as const;

/** Add a card to Apple Pay or Google Pay (mocked at the adapter). */
export class ProvisionWalletDto {
  @ApiProperty({ enum: WALLETS })
  @IsIn(WALLETS)
  wallet!: (typeof WALLETS)[number];

  @ApiProperty({ example: 'Ayesha’s iPhone', maxLength: 60 })
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  deviceName!: string;
}

/**
 * A simulated tap of the phone at a terminal (sandbox only).
 *
 * No token, no channel and no asset: the token is the wallet's and never leaves
 * the server, a wallet tap is contactless by definition, and the currency is
 * the card's.
 */
export class WalletTapDto {
  @ApiProperty({ example: 'mrc-daily-grocer' })
  @IsString()
  @MaxLength(64)
  merchantId!: string;

  @ApiProperty({ example: '12.40' })
  @Matches(/^\d+(\.\d{1,8})?$/, { message: 'amount must be a decimal string' })
  amount!: string;
}

export class ListQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  cursor?: string;
}
