import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class FetchBillDto {
  @ApiProperty({ example: 'metro-power', description: 'Biller id from GET /billers' })
  @IsString()
  @Length(2, 64)
  billerId!: string;

  /**
   * The consumer number exactly as printed on the bill. Kept as a string and
   * never coerced to a number: leading zeros are significant on most utility
   * references, and `04001234` parsed as a number comes back as `4001234`.
   */
  @ApiProperty({ example: '04001234567890', description: 'Consumer number as printed' })
  @IsString()
  @Matches(/^[A-Za-z0-9-]{4,32}$/, {
    message: 'reference may contain letters, digits and hyphens only',
  })
  reference!: string;

  @ApiPropertyOptional({ example: 'USD', description: 'Defaults to the wallet asset, USD' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset?: string;
}

export class SaveBillerDto {
  @ApiProperty({ example: 'metro-power' })
  @IsString()
  @Length(2, 64)
  billerId!: string;

  @ApiProperty({ example: '04001234567890' })
  @IsString()
  @Matches(/^[A-Za-z0-9-]{4,32}$/)
  reference!: string;

  @ApiPropertyOptional({ example: 'Home electricity', maxLength: 60 })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  nickname?: string;
}

export class BillHistoryQueryDto {
  @ApiPropertyOptional({ enum: ['fetched', 'paid', 'failed', 'expired'] })
  @IsOptional()
  @IsIn(['fetched', 'paid', 'failed', 'expired'])
  status?: 'fetched' | 'paid' | 'failed' | 'expired';

  @ApiPropertyOptional({ example: 'electricity' })
  @IsOptional()
  @IsString()
  @Length(2, 32)
  category?: string;

  @ApiPropertyOptional({ example: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ description: 'Opaque cursor from the previous page' })
  @IsOptional()
  @IsString()
  cursor?: string;
}
