import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * A ceiling on participants, on both endpoints.
 *
 * Not a technical limit — it is the point past which a "split the bill" screen
 * stops being a bill and starts being a mailing list. It also bounds the
 * handle-resolution fan-out, which is one HTTP call per participant.
 */
const MAX_PARTICIPANTS = 25;

export class CreateRequestDto {
  @ApiProperty({
    example: ['@ayesha', '@bilal'],
    description: 'Handles to ask. Each is asked for `amount`.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PARTICIPANTS)
  @IsString({ each: true })
  from!: string[];

  @ApiProperty({ example: 'USD' })
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset!: string;

  /** Major units, decimal string — never a JSON number (ADR-006). */
  @ApiProperty({ example: '20.00', description: 'Amount asked of each person' })
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;

  @ApiPropertyOptional({ example: 'Concert tickets', maxLength: 140 })
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;

  @ApiPropertyOptional({ example: 30, minimum: 1, maximum: 365 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

export class SplitParticipantDto {
  @ApiProperty({ example: '@ayesha' })
  @IsString()
  @Length(3, 254)
  from!: string;

  /** Required for `custom`; ignored otherwise. */
  @ApiPropertyOptional({ example: '33.34' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount?: string;

  /** Required for `shares`; ignored otherwise. A couple is 2, a big eater 3. */
  @ApiPropertyOptional({ example: 2, minimum: 1, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  shares?: number;
}

export class CreateSplitDto {
  @ApiProperty({ example: '100.00', description: 'The whole bill, major units' })
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'total must be a positive decimal string' })
  total!: string;

  @ApiProperty({ example: 'USD' })
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset!: string;

  @ApiPropertyOptional({ enum: ['even', 'custom', 'shares'], default: 'even' })
  @IsOptional()
  @IsIn(['even', 'custom', 'shares'])
  method?: 'even' | 'custom' | 'shares';

  @ApiProperty({ type: [SplitParticipantDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PARTICIPANTS)
  @ValidateNested({ each: true })
  @Type(() => SplitParticipantDto)
  participants!: SplitParticipantDto[];

  /**
   * Whether the organiser is one of the people the bill is split between.
   *
   * It changes the divisor, not the recipients: with three friends and
   * `includeMe`, a 400 bill is four shares of 100 and three requests go out —
   * not three shares of 133.33. Leaving this to the client would put the
   * division in a form, and the remainder rule along with it.
   *
   * Defaults to **false**, so `total` divides among `participants` and nothing
   * else — the only reading the field names support. The UI defaults its own
   * checkbox to true, because a person splitting dinner was at the dinner; that
   * is a sensible default for a form, not for an API, and the client sends it
   * explicitly rather than relying on the server to guess.
   */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  includeMe?: boolean;

  @ApiPropertyOptional({ example: 'Dinner at Kolachi', maxLength: 140 })
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;

  @ApiPropertyOptional({ example: 30, minimum: 1, maximum: 365 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}
