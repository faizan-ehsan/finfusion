import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export class SendNotificationDto {
  @IsString() userId!: string;
  @IsString() @MaxLength(64) templateKey!: string;
  @IsOptional() @IsObject() vars?: Record<string, string>;
  @IsOptional() @IsIn(['en', 'ur']) locale?: 'en' | 'ur';
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() phone?: string;
}

/** An email to an address with no FinFusion account behind it (a business's customer). */
export class SendEmailDto {
  @IsString() @MaxLength(254) @Matches(/^[^@\s]+@[^@\s]+\.[^@\s]+$/) email!: string;
  @IsString() @MaxLength(64) templateKey!: string;
  @IsOptional() @IsObject() vars?: Record<string, string>;
  @IsOptional() @IsIn(['en', 'ur']) locale?: 'en' | 'ur';
}

export class SetPreferenceDto {
  @IsString() @MaxLength(48) category!: string;
  @IsOptional() @IsBoolean() email?: boolean;
  @IsOptional() @IsBoolean() sms?: boolean;
  @IsOptional() @IsBoolean() push?: boolean;
  @IsOptional() @IsBoolean() inApp?: boolean;
}

/**
 * Quiet hours and the daily digest (Phase 0–7 audit). Every field optional:
 * what is sent changes, what is not stays.
 */
export class UpdateSettingsDto {
  @IsOptional() @IsBoolean() quietEnabled?: boolean;
  @IsOptional() @IsString() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'quietStart must be HH:MM' }) quietStart?: string;
  @IsOptional() @IsString() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'quietEnd must be HH:MM' }) quietEnd?: string;
  @IsOptional() @IsString() @MaxLength(64) timeZone?: string;
  @IsOptional() @IsBoolean() digestEnabled?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(23) digestHour?: number;
}

export class PushTokenDto {
  @IsIn(['ios', 'android', 'web']) platform!: 'ios' | 'android' | 'web';
  @IsString() @MaxLength(512) token!: string;
}
