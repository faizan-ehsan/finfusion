import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';

export class UpdateProfileDto {
  @IsOptional() @IsString() @MaxLength(80) displayName?: string;
  @IsOptional() @IsString() @Length(3, 3) primaryCurrency?: string;
  @IsOptional() @IsString() @Length(2, 5) locale?: string;
  @IsOptional() @IsString() @Length(2, 2) country?: string;
  @IsOptional() @IsString() @MaxLength(256) avatarKey?: string;
}

export class CreateBusinessDto {
  @IsString() @MaxLength(80) displayName!: string;
  @IsOptional() @IsString() @MaxLength(160) legalName?: string;
}

export class SetTagDto {
  @IsString() @Length(3, 20) tag!: string;
}

export class AddMemberDto {
  @IsString() memberUserId!: string;
  @IsIn(['admin', 'member', 'viewer']) role!: 'admin' | 'member' | 'viewer';
}

export class AddContactDto {
  @IsString() @MaxLength(80) name!: string;
  @IsOptional() @IsString() @Length(3, 20) tag?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsBoolean() favorite?: boolean;
}

/** Every field optional — the common case is toggling `favorite` alone. */
export class UpdateContactDto {
  @IsOptional() @IsString() @MaxLength(80) name?: string;
  @IsOptional() @IsString() @Length(3, 20) tag?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsBoolean() favorite?: boolean;
}
