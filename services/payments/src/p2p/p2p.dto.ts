import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

export class ResolveRecipientDto {
  @ApiProperty({ example: '@ayesha', description: '@tag, email address or phone number' })
  @IsString()
  @Length(3, 254)
  handle!: string;
}

export class SendP2pDto {
  @ApiProperty({
    example: '@ayesha',
    description:
      'Recipient handle: @tag, email or phone. QR codes encode the same handle, so scanning ' +
      'and typing take the identical path.',
  })
  @IsString()
  @Length(3, 254)
  to!: string;

  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/, { message: 'asset must be an uppercase asset code' })
  asset!: string;

  /**
   * MAJOR units as a decimal string — "12.50", never 12.5 as a number.
   * A JSON number would round-trip through a float, and 0.1 + 0.2 is not a
   * theoretical problem when it is someone's money (ADR-006).
   */
  @ApiProperty({ example: '12.50', description: 'Major units, decimal string' })
  @Matches(/^\d+(\.\d{1,18})?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;

  @ApiPropertyOptional({ example: 'Lunch 🍜', maxLength: 140 })
  @IsOptional()
  @IsString()
  @Length(0, 140)
  note?: string;

  /**
   * How the sender picked this recipient. Only the client knows the difference
   * between a scanned QR, a tapped contact and a typed handle — by the time the
   * request arrives they all look like the same string — and M12's fraud models
   * care about the distinction, so it is captured at the only point it exists.
   * Omitted, it is inferred from what the handle turned out to be.
   */
  @ApiPropertyOptional({ enum: ['tag', 'email', 'phone', 'qr', 'link', 'contact'] })
  @IsOptional()
  @IsIn(['tag', 'email', 'phone', 'qr', 'link', 'contact'])
  channel?: 'tag' | 'email' | 'phone' | 'qr' | 'link' | 'contact';
}
