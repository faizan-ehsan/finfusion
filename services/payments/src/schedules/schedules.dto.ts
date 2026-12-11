import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class CreateScheduleDto {
  @ApiProperty({ example: '@landlord', description: '@tag, email or phone' })
  @IsString()
  @Length(3, 254)
  to!: string;

  @ApiProperty({ example: 'USD' })
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset!: string;

  @ApiProperty({ example: '1200.00', description: 'Major units, decimal string' })
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;

  @ApiProperty({ enum: ['once', 'daily', 'weekly', 'monthly', 'yearly'] })
  @IsIn(['once', 'daily', 'weekly', 'monthly', 'yearly'])
  freq!: 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';

  @ApiPropertyOptional({ example: 1, description: '2 + weekly = fortnightly' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  interval?: number;

  /**
   * IANA zone. Required rather than defaulted: "9am" means 9am where the person
   * lives, and guessing the server's zone would put every run some unpredictable
   * number of hours out without anything looking broken.
   */
  @ApiProperty({ example: 'Asia/Karachi', description: 'IANA timezone' })
  @IsString()
  @Length(3, 64)
  timezone!: string;

  @ApiPropertyOptional({ example: 9, description: 'Local hour, 0–23' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  hour?: number;

  @ApiPropertyOptional({ example: 0, description: 'Local minute, 0–59' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(59)
  minute?: number;

  @ApiPropertyOptional({ example: 1, description: '0=Sunday … 6=Saturday. Weekly only.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  weekday?: number;

  /** Monthly and yearly. 31 clamps to the last day of a shorter month. */
  @ApiPropertyOptional({ example: 1, description: '1–31; clamps to month length' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(31)
  dayOfMonth?: number;

  @ApiPropertyOptional({ example: 4, description: '1–12. Yearly only.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  month?: number;

  @ApiPropertyOptional({ example: '2026-02-01T00:00:00Z' })
  @IsOptional()
  @IsISO8601()
  startAt?: string;

  @ApiPropertyOptional({ example: '2027-02-01T00:00:00Z' })
  @IsOptional()
  @IsISO8601()
  endAt?: string;

  @ApiPropertyOptional({ example: 12, description: 'Stop after this many runs' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  maxOccurrences?: number;

  @ApiPropertyOptional({ example: 'Rent' })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  name?: string;

  @ApiPropertyOptional({ example: 'Flat 3B, March' })
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;
}

/**
 * Deliberately narrow.
 *
 * Amount, recipient and frequency are **not** editable: changing what a
 * standing instruction pays, or to whom, is a new authorisation decision, and
 * quietly mutating one the user approved months ago is how a compromised
 * session turns a £10 subscription into a £10,000 transfer. Cancel and create
 * instead — it costs one extra call and leaves an honest audit trail.
 */
export class UpdateScheduleDto {
  @ApiPropertyOptional({ enum: ['active', 'paused'], description: 'Pause or resume' })
  @IsOptional()
  @IsIn(['active', 'paused'])
  status?: 'active' | 'paused';

  @ApiPropertyOptional({ example: 'Rent — flat 3B' })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;

  @ApiPropertyOptional({ description: 'Bring the end date forward, or clear it' })
  @IsOptional()
  @IsISO8601()
  endAt?: string;
}
