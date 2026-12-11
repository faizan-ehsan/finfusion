import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';

export class CreateLinkDto {
  @ApiProperty({ example: 'USD' })
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset!: string;

  /**
   * Omit for an open link where the payer chooses. A tip jar and an invoice are
   * the same object with and without this field.
   */
  @ApiPropertyOptional({ example: '25.00', description: 'Fixed amount; omit to let the payer choose' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount?: string;

  @ApiPropertyOptional({ default: false, description: 'Stays open after being paid' })
  @IsOptional()
  @IsBoolean()
  reusable?: boolean;

  @ApiPropertyOptional({ example: 'Design work — March' })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  title?: string;

  @ApiPropertyOptional({ example: 'Thanks!' })
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;

  @ApiPropertyOptional({ example: 7, minimum: 1, maximum: 365 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

export class PayLinkDto {
  /** Required on an open link, refused on a fixed one. */
  @ApiPropertyOptional({ example: '25.00' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount?: string;

  /**
   * Echo back the id from a previous attempt to retry safely.
   *
   * A guest has no account for an `Idempotency-Key` to be scoped to, so the
   * server mints one and returns it. Sending it again makes the retry a replay
   * rather than a second payment.
   */
  @ApiPropertyOptional({ description: 'From a previous attempt, to retry safely' })
  @IsOptional()
  @IsString()
  @Length(8, 64)
  paymentId?: string;

  /** Self-declared and never verified — for the receipt, not for identity. */
  @ApiPropertyOptional({ example: 'Ayesha' })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  guestName?: string;

  @ApiPropertyOptional({ example: 'ayesha@example.com' })
  @IsOptional()
  @IsEmail()
  guestEmail?: string;
}
