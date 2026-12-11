import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BUSINESS_TYPES } from '../db/schema.js';

/** The documents identity-kyc's `business` tier requires (`tier.ts`). */
export const KYB_DOCUMENTS = ['incorporation', 'ubo_declaration', 'director_id'] as const;

export class CreateMerchantDto {
  @ApiProperty({ example: 'Chai & Co.', description: 'What customers see on checkout and receipts' })
  @IsString()
  @Length(2, 60)
  displayName!: string;

  @ApiProperty({ example: 'PK', description: 'ISO 3166-1 alpha-2' })
  @Matches(/^[A-Z]{2}$/, { message: 'country must be a two-letter ISO code' })
  country!: string;

  @ApiPropertyOptional({ example: 'USD', description: 'Fiat asset checkouts default to' })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/, { message: 'defaultAsset must be a three-letter fiat code' })
  defaultAsset?: string;
}

/**
 * Everything the business-details step and the settings page can change.
 * Every field optional — a PATCH — and `null` is not accepted as "clear": a
 * field once given stays given, because KYB was decided on it.
 */
export class UpdateMerchantDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 60)
  displayName?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @Length(2, 120)
  legalName?: string;

  @ApiPropertyOptional({ enum: BUSINESS_TYPES }) @IsOptional() @IsIn(BUSINESS_TYPES)
  businessType?: (typeof BUSINESS_TYPES)[number];

  @ApiPropertyOptional({ example: 'PK' }) @IsOptional() @Matches(/^[A-Z]{2}$/)
  country?: string;

  @ApiPropertyOptional({ example: '5812', description: 'ISO 18245 merchant category code' })
  @IsOptional()
  @Matches(/^[0-9]{4}$/, { message: 'mcc must be four digits' })
  mcc?: string;

  @ApiPropertyOptional({ example: 'https://chai.example' })
  @IsOptional()
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'], require_tld: false })
  @MaxLength(200)
  website?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500)
  description?: string;

  @ApiPropertyOptional() @IsOptional() @IsEmail() @MaxLength(200)
  supportEmail?: string;

  @ApiPropertyOptional() @IsOptional() @Matches(/^\+?[0-9 ()-]{6,20}$/)
  supportPhone?: string;

  @ApiPropertyOptional({ example: 'CHAI AND CO', description: '5–22 characters: A–Z, 0–9, space . * & -' })
  @IsOptional()
  @Matches(/^[A-Z0-9 .*&-]{5,22}$/, {
    message: 'statementDescriptor must be 5–22 capital letters, digits, spaces or . * & -',
  })
  statementDescriptor?: string;

  @ApiPropertyOptional({ example: 'USD' }) @IsOptional() @Matches(/^[A-Z]{3}$/)
  defaultAsset?: string;

  @ApiPropertyOptional({ example: '#4F46E5' }) @IsOptional() @Matches(/^#[0-9A-Fa-f]{6}$/)
  brandColor?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @Length(4, 32)
  vatNumber?: string;
}

export class UboDto {
  @ApiProperty({ example: 'Ayesha Khan' }) @IsString() @Length(2, 120)
  fullName!: string;

  @ApiProperty({ example: 60, minimum: 0, maximum: 100 }) @IsInt() @Min(0) @Max(100)
  ownershipPct!: number;

  @ApiProperty({ example: 'PK' }) @Matches(/^[A-Z]{2}$/)
  nationality!: string;

  @ApiProperty() @IsBoolean()
  isDirector!: boolean;
}

export class SetUbosDto {
  @ApiProperty({ type: [UboDto] })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => UboDto)
  ubos!: UboDto[];
}

export class KybDocumentDto {
  @ApiProperty({ enum: KYB_DOCUMENTS })
  @IsIn(KYB_DOCUMENTS)
  docType!: (typeof KYB_DOCUMENTS)[number];

  /** Reference to the uploaded file (the presigned-upload key), as for personal KYC. */
  @ApiProperty({ example: 'kyb/incorporation-2026.pdf' })
  @IsString()
  @MinLength(3)
  @MaxLength(256)
  storageKey!: string;
}
