import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

export class TitleFetchDto {
  @ApiProperty({ example: 'PK24HABB0000001234567890', description: 'Beneficiary IBAN' })
  @IsString()
  @Length(15, 42)
  iban!: string;
}

export class InitiateTransferDto {
  @ApiProperty({ example: 'PK24HABB0000001234567890' })
  @IsString()
  @Length(15, 42)
  iban!: string;

  @ApiProperty({ enum: ['instant', 'wire'] })
  @IsIn(['instant', 'wire'])
  rail!: 'instant' | 'wire';

  @ApiProperty({ example: 'USD' })
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset!: string;

  /** Major units, decimal string — never a JSON number (ADR-006). */
  @ApiProperty({ example: '500.00' })
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;

  /**
   * The name the client displayed after title fetch, echoed back.
   *
   * Optional in the schema but load-bearing when present: the server rejects
   * the transfer if it no longer matches. Without it, title fetch would be
   * decorative — a client could show one name and submit a different account,
   * which is precisely the substitution the feature exists to prevent.
   */
  @ApiPropertyOptional({ example: 'Ayesha Khan' })
  @IsOptional()
  @IsString()
  @Length(1, 140)
  confirmedTitle?: string;

  @ApiPropertyOptional({ example: 'Rent', maxLength: 140 })
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;
}
