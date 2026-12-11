import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/*
 * Request shapes for rewards. Types and lengths only — the rules (minimums,
 * budgets, abuse limits, four eyes) are in the services, which name the field
 * and the rule in every refusal.
 */

export class RedeemPointsDto {
  @ApiProperty({ example: 500, description: 'Whole points, at least 500' }) @IsInt() @Min(1) @Max(1_000_000_000) points!: number;
}

export class ReferralApplyDto {
  @ApiProperty({ example: 'FFAB12CD', description: "A friend's referral code" }) @IsString() @MaxLength(20) code!: string;
}

export class PromoRedeemDto {
  @ApiProperty({ example: 'WELCOME100' }) @IsString() @MaxLength(40) code!: string;
}

export class CampaignDto {
  @ApiPropertyOptional({ example: 'GAS15', description: 'Capital letters, digits, _ — the ledger account context. Create only.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  code?: string;
  @ApiPropertyOptional({ enum: ['cashback', 'promo'], description: 'Create only' }) @IsOptional() @IsIn(['cashback', 'promo']) kind?: 'cashback' | 'promo';
  @ApiPropertyOptional({ example: '15% back on gas bills' }) @IsOptional() @IsString() @MaxLength(80) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) description?: string;
  @ApiPropertyOptional({ enum: ['bill_paid', 'topup', 'merchant_payment'] }) @IsOptional() @IsIn(['bill_paid', 'topup', 'merchant_payment']) trigger?: string;
  @ApiPropertyOptional({ example: 'gas', description: 'A bill category, for a bill_paid campaign' }) @IsOptional() @IsString() @MaxLength(40) category?: string;
  @ApiPropertyOptional({ example: 15, description: 'Percent of what was paid, to two decimals' }) @IsOptional() percent?: number;
  @ApiPropertyOptional({ example: '150.00', description: 'PKR cap per grant' }) @IsOptional() @IsString() @MaxLength(20) maxPerGrant?: string;
  @ApiPropertyOptional({ example: 3, description: 'Grants per person, at most' }) @IsOptional() perUserLimit?: number;
  @ApiPropertyOptional({ example: '50000.00', description: 'PKR, the most the campaign can pay in all' }) @IsOptional() @IsString() @MaxLength(20) budget?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() endsAt?: string;
}

export class PromoCodeDto {
  @ApiProperty({ description: 'A promo campaign' }) @IsString() campaignId!: string;
  @ApiProperty({ example: 'EID2026' }) @IsString() @MaxLength(40) code!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiProperty({ example: '100.00', description: 'PKR paid per redemption' }) @IsString() @MaxLength(20) reward!: string;
  @ApiProperty({ example: 500 }) @IsInt() @Min(1) maxRedemptions!: number;
  @ApiProperty({ example: '2026-12-31T23:59:59Z' }) @IsString() expiresAt!: string;
}
