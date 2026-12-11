import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/** P04 §Backend: "batch intake (CSV/API), ≤10k recipients". */
export const MAX_PAYOUT_ROWS = 10_000;

export class PayoutRowDto {
  /**
   * A FinFusion handle (`@tag`, email, phone) or an IBAN.
   *
   * One field, not two, and the destination is *derived* rather than declared.
   * A row that could say `destination: bank` while carrying an `@tag` is a row
   * that can disagree with itself, and the disagreement would be resolved
   * differently by the validator and by the executor.
   */
  @ApiProperty({ example: '@ayesha' })
  @IsString()
  @Length(3, 64)
  recipient!: string;

  /** MAJOR units as a decimal string — never a JSON number (ADR-006). */
  @ApiProperty({ example: '250.00' })
  @Matches(/^\d+(\.\d{1,8})?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;

  @ApiPropertyOptional({ example: 'Ayesha Khan', description: 'For the reconciliation report' })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  name?: string;

  @ApiPropertyOptional({ example: 'March salary' })
  @IsOptional()
  @IsString()
  @Length(1, 140)
  reference?: string;
}

export class CreatePayoutBatchDto {
  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset!: string;

  /**
   * Rows as JSON, for the API path. The CSV path posts to `/payouts/batches/csv`
   * instead and is parsed server-side.
   *
   * Two endpoints rather than one that sniffs its body: a payload that could be
   * either is a payload something has to guess about, and guessing wrong on a
   * payroll file is not a recoverable error.
   */
  @ApiProperty({ type: [PayoutRowDto], maxItems: MAX_PAYOUT_ROWS })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PAYOUT_ROWS)
  @ValidateNested({ each: true })
  @Type(() => PayoutRowDto)
  rows!: PayoutRowDto[];

  @ApiPropertyOptional({ example: 'march-payroll.csv' })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  filename?: string;

  /**
   * Ask for a second person to approve before anything is paid.
   *
   * Opt-in per batch rather than a global setting, because M04 §Security calls
   * it "optional dual-approval for business" and the same account may run both
   * a two-person payroll and a one-person supplier payment.
   */
  @ApiPropertyOptional({ description: 'Require a second user to approve before execution' })
  @IsOptional()
  @IsIn([true, false])
  requireApproval?: boolean;
}

export class CsvPayoutBatchDto {
  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset!: string;

  @ApiProperty({ description: 'The file contents', example: 'recipient,amount\n@ayesha,10.00\n' })
  @IsString()
  @Length(1, 4_000_000)
  csv!: string;

  /**
   * Which column holds what, when the file does not use the default names.
   *
   * Screen 46 lists "column mapping" as a function, and it is the difference
   * between accepting a payroll export and asking somebody to rewrite one. The
   * *values* are the header names in their file.
   */
  @ApiPropertyOptional({ example: { recipient: 'iban', amount: 'net pay' } })
  @IsOptional()
  mapping?: Record<string, string>;

  @ApiPropertyOptional({ example: 'march-payroll.csv' })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  filename?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsIn([true, false])
  requireApproval?: boolean;
}

export class ApproveBatchDto {
  @ApiProperty({ enum: ['approve', 'reject'] })
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @ApiPropertyOptional({ example: 'Checked against the payroll register' })
  @IsOptional()
  @IsString()
  @Length(3, 200)
  note?: string;
}
