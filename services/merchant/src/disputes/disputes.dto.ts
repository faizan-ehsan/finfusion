import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CUSTOMER_REASONS } from './math.js';

/*
 * Request shapes for disputes. Types and lengths only — the rules (what can be
 * disputed, by whom, in which state, until when) are in the service, which
 * names the field and the rule.
 */

export class OpenDisputeDto {
  @ApiProperty({ enum: CUSTOMER_REASONS, example: 'not_received' })
  @IsString()
  @IsIn([...CUSTOMER_REASONS])
  reasonCode!: string;

  @ApiProperty({ example: 'The parcel never arrived; tracking stopped at the depot on the 3rd.', description: '5–1000 characters' })
  @IsString()
  @MaxLength(1_000)
  reason!: string;

  @ApiPropertyOptional({ example: '40.00', description: 'Major units; all that can still be disputed by default' })
  @IsOptional()
  @IsString()
  @MaxLength(24)
  amount?: string;
}

export class TestDisputeDto extends OpenDisputeDto {
  @ApiProperty({ description: 'A test-mode payment of this business' })
  @IsUUID()
  paymentId!: string;
}

export class DisputeMessageDto {
  @ApiProperty({ example: 'Delivered on the 5th — the signed proof of delivery is attached.', description: '1–4000 characters' })
  @IsString()
  @MaxLength(4_000)
  message!: string;
}

/** The multipart form's text field alongside `file`. */
export class DisputeFileDto {
  @ApiPropertyOptional({ description: 'What the file shows, up to 500 characters' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class DecideDisputeDto {
  @ApiProperty({ enum: ['won', 'lost'], description: 'From the business’s side: won keeps the payment, lost repays the customer' })
  @IsIn(['won', 'lost'])
  outcome!: 'won' | 'lost';

  @ApiPropertyOptional({ description: 'Why — shown to both sides, up to 1000 characters' })
  @IsOptional()
  @IsString()
  @MaxLength(1_000)
  note?: string;
}
