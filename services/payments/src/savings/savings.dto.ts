import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

/** MAJOR units as a decimal string — never a JSON number (ADR-006). */
const MONEY = /^\d+(\.\d{1,8})?$/;

export class CreatePocketDto {
  @ApiProperty({ example: 'Hajj fund' })
  @IsString()
  @Length(1, 60)
  name!: string;

  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset!: string;

  @ApiPropertyOptional({ example: '5000.00', description: 'What they are saving towards' })
  @IsOptional()
  @Matches(MONEY, { message: 'goal must be a positive decimal string' })
  goal?: string;

  @ApiPropertyOptional({ example: '2027-06-01' })
  @IsOptional()
  @IsISO8601()
  targetDate?: string;

  /**
   * Seed the pocket at creation.
   *
   * Optional, and separate from `goal`: a goal is an aspiration, an opening
   * deposit is money. Conflating them would make "I want to save 5,000" move
   * 5,000 out of somebody's wallet.
   */
  @ApiPropertyOptional({ example: '50.00', description: 'Opening deposit' })
  @IsOptional()
  @Matches(MONEY, { message: 'openingDeposit must be a positive decimal string' })
  openingDeposit?: string;
}

export class CreateTermDepositDto {
  @ApiProperty({ example: '6-month term' })
  @IsString()
  @Length(1, 60)
  name!: string;

  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset!: string;

  /** The principal. Required — a term deposit with nothing in it earns nothing. */
  @ApiProperty({ example: '1000.00' })
  @Matches(MONEY, { message: 'principal must be a positive decimal string' })
  principal!: string;

  @ApiProperty({ example: 180, description: 'Term length in days' })
  @IsInt()
  @Min(1)
  @Max(3_650)
  termDays!: number;
}

export class PocketMoveDto {
  @ApiProperty({ example: '25.00' })
  @Matches(MONEY, { message: 'amount must be a positive decimal string' })
  amount!: string;

  @ApiPropertyOptional({ example: 'Birthday money' })
  @IsOptional()
  @IsString()
  @Length(1, 140)
  note?: string;
}

export class UpdatePocketDto {
  @ApiPropertyOptional({ example: 'Hajj 2027' })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  name?: string;

  @ApiPropertyOptional({ example: '6000.00' })
  @IsOptional()
  @Matches(MONEY, { message: 'goal must be a positive decimal string' })
  goal?: string;

  @ApiPropertyOptional({ example: '2027-12-01' })
  @IsOptional()
  @IsISO8601()
  targetDate?: string;
}

export class SaveRuleDto {
  @ApiProperty({ enum: ['round_up', 'auto_save'] })
  @IsIn(['round_up', 'auto_save'])
  kind!: 'round_up' | 'auto_save';

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /**
   * Round to this multiple, in MAJOR units — `1.00` means to the nearest whole.
   *
   * A multiple rather than a fixed "round to the nearest unit", so a JPY user
   * and a KWD user both get something sensible.
   */
  @ApiPropertyOptional({ example: '1.00', description: 'round_up: the multiple' })
  @IsOptional()
  @Matches(MONEY, { message: 'roundTo must be a positive decimal string' })
  roundTo?: string;

  /**
   * The most one round-up may move.
   *
   * Not optional in effect — the service supplies a default — because without a
   * ceiling a 0.01 payment rounded to the nearest 100.00 moves 99.99 out of
   * somebody's wallet to save them a penny.
   */
  @ApiPropertyOptional({ example: '5.00', description: 'round_up: per-payment ceiling' })
  @IsOptional()
  @Matches(MONEY, { message: 'maxRoundUp must be a positive decimal string' })
  maxRoundUp?: string;

  @ApiPropertyOptional({ example: '100.00', description: 'auto_save: amount per run' })
  @IsOptional()
  @Matches(MONEY, { message: 'amount must be a positive decimal string' })
  amount?: string;

  @ApiPropertyOptional({ enum: ['daily', 'weekly', 'monthly'] })
  @IsOptional()
  @IsIn(['daily', 'weekly', 'monthly'])
  cadence?: 'daily' | 'weekly' | 'monthly';
}

/**
 * A rule plus the pocket it belongs to, for the flat `POST /savings/rules`.
 *
 * M04 §API names `POST /savings/rules` alongside `POST /savings/pockets` and
 * `POST /savings/deposits`, and only the nested `POST /savings/pockets/:id/rules`
 * had been built. Both now exist and both call the same service method — the
 * nested form is what screen 55 (one pocket, open in front of you) reaches for,
 * the flat form is what a client holding a pocket id already uses, and it is
 * the one the contract names.
 *
 * Extending rather than duplicating, so a field added to a rule cannot be added
 * to one route and forgotten on the other.
 */
export class CreateRuleDto extends SaveRuleDto {
  @ApiProperty({ format: 'uuid', description: 'The pocket this rule saves into' })
  @IsUUID()
  pocketId!: string;
}

export class ProjectionQueryDto {
  @ApiProperty({ example: '1000.00' })
  @Matches(MONEY, { message: 'principal must be a positive decimal string' })
  principal!: string;

  @ApiProperty({ example: 180 })
  @IsInt()
  @Min(1)
  @Max(3_650)
  termDays!: number;

  @ApiPropertyOptional({ example: 'USD' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset?: string;
}
