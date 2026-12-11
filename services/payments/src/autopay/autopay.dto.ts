import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';

export class CreateAutopayDto {
  @ApiProperty({ example: 'metro-power' })
  @IsString()
  @Length(2, 64)
  billerId!: string;

  @ApiProperty({ example: '04001234567890', description: 'Consumer number as printed' })
  @IsString()
  @Matches(/^[A-Za-z0-9-]{4,32}$/, {
    message: 'reference may contain letters, digits and hyphens only',
  })
  reference!: string;

  /**
   * MAJOR units as a decimal string, never a JSON number (ADR-006).
   *
   * This is the whole safety mechanism of the feature, so it is required rather
   * than defaulted: a rule that pays "whatever the bill says" with no ceiling is
   * not something anybody should be able to create by omission.
   */
  @ApiProperty({ example: '200.00', description: 'Per-payment ceiling, major units' })
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'maxAmount must be a positive decimal string' })
  maxAmount!: string;

  @ApiPropertyOptional({ example: 3, minimum: 0, maximum: 28, description: 'Days before due date' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(28)
  payDaysBefore?: number;

  @ApiPropertyOptional({ example: 'USD' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset?: string;
}

export class UpdateAutopayDto {
  /**
   * Enable or disable. Disabling takes effect immediately; enabling puts the
   * rule back in the queue for the next check.
   */
  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /**
   * Raising this is treated as a new authorisation and re-runs the risk gate,
   * step-up included. Lowering it does not — reducing what you have agreed to
   * pay is not something an attacker wants to do.
   */
  @ApiPropertyOptional({ example: '250.00' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'maxAmount must be a positive decimal string' })
  maxAmount?: string;

  @ApiPropertyOptional({ example: 5, minimum: 0, maximum: 28 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(28)
  payDaysBefore?: number;
}
