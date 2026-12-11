import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/*
 * Request shapes for settlement and withdrawals. Types and lengths only — the
 * rules (test mode only, live only, owner only, step-up, at most what can be
 * withdrawn) are in the services, which name the field and the rule.
 */

export class TestSettlementRunDto {
  @ApiPropertyOptional({ example: 'USD', description: 'One currency; every currency with unsettled test payments by default' })
  @IsOptional()
  @IsString()
  @MaxLength(3)
  asset?: string;

  @ApiPropertyOptional({ description: 'Release reserves too, as if their 90 days had passed', default: false })
  @IsOptional()
  @IsBoolean()
  includeReserve?: boolean;
}

export class WithdrawDto {
  @ApiProperty({ example: 'USD' }) @IsString() @MaxLength(3) asset!: string;
  @ApiProperty({ example: '250.00', description: 'Major units; at most the withdrawable balance' }) @IsString() @MaxLength(24) amount!: string;
}
