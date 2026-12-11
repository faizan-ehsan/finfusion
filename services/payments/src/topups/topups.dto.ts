import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

export class CreateTopupDto {
  /**
   * Anything a person might type — `03001234567`, `+92 300 1234567`,
   * `0092-300-1234567`. Normalised server-side rather than validated into a
   * single accepted spelling, because a top-up that fails on a space is a
   * top-up nobody completes.
   */
  @ApiProperty({ example: '03001234567', description: 'Mobile number, any common format' })
  @IsString()
  @Length(7, 24)
  msisdn!: string;

  /**
   * Optional. Detection is a longest-prefix guess and is sometimes wrong after
   * number portability, so the client may override it — and when it does, the
   * override wins.
   */
  @ApiPropertyOptional({ example: 'jazz', description: 'Overrides operator detection' })
  @IsOptional()
  @IsString()
  @Length(2, 40)
  operatorId?: string;

  /** Either an amount or a bundle. Both, or neither, is a validation error. */
  @ApiPropertyOptional({ example: '5.00', description: 'Major units, for a balance top-up' })
  @IsOptional()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amount must be a positive decimal string' })
  amount?: string;

  @ApiPropertyOptional({ example: 'jazz-weekly-hybrid' })
  @IsOptional()
  @IsString()
  @Length(2, 64)
  bundleId?: string;

  @ApiPropertyOptional({ example: 'USD' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset?: string;

  /** Remember this number for next time (screen 39, "saved numbers"). */
  @ApiPropertyOptional({ example: "Mum's phone" })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  saveAs?: string;
}

export class CreateDonationDto {
  @ApiProperty({ example: 'clean-water' })
  @IsString()
  @Length(2, 64)
  causeId!: string;

  @ApiProperty({ example: '25.00', description: 'Major units' })
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;

  /** Anonymous to the cause. The receipt still names the donor. */
  @ApiPropertyOptional({ example: false })
  @IsOptional()
  @IsBoolean()
  anonymous?: boolean;

  @ApiPropertyOptional({ example: false, description: 'Repeat monthly (M07 schedules it)' })
  @IsOptional()
  @IsBoolean()
  recurring?: boolean;

  @ApiPropertyOptional({ example: 'USD' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset?: string;
}

export class BuyVoucherDto {
  /**
   * A face value from the published denominations, not free text.
   *
   * Fixed values are what make a voucher recognisable as a product and keep the
   * outstanding-liability balance readable. A free-text amount would also make
   * every voucher a slightly different object to reconcile.
   */
  @ApiProperty({ example: '25.00', description: 'One of the published denominations' })
  @Matches(/^\d+(\.\d{1,2})?$/)
  amount!: string;

  @ApiPropertyOptional({ example: 'Happy birthday!', maxLength: 140 })
  @IsOptional()
  @IsString()
  @Length(1, 140)
  note?: string;

  @ApiPropertyOptional({ example: 'USD' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset?: string;
}

export class RedeemVoucherDto {
  @ApiProperty({ example: 'FIN-4K2P-9QW3-77XZ' })
  @IsString()
  @Length(8, 32)
  code!: string;
}

export class SaveNumberDto {
  @ApiProperty({ example: '03001234567' })
  @IsString()
  @Length(7, 24)
  msisdn!: string;

  @ApiPropertyOptional({ example: "Mum's phone" })
  @IsOptional()
  @IsString()
  @Length(1, 60)
  label?: string;
}

export class BundleQueryDto {
  @ApiPropertyOptional({ example: 'jazz' })
  @IsOptional()
  @IsString()
  operatorId?: string;

  @ApiPropertyOptional({ enum: ['data', 'calls', 'sms', 'hybrid'] })
  @IsOptional()
  @IsIn(['data', 'calls', 'sms', 'hybrid'])
  kind?: string;
}
