import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length, Matches } from 'class-validator';

export class QuoteRemittanceDto {
  /**
   * Either a corridor id, or the pair a person actually picks in the UI.
   *
   * Both accepted because screen 43 has a CorridorPicker (which knows ids) and
   * a deep link from "send money home" would carry a country.
   */
  @ApiPropertyOptional({ example: 'GB-PK' })
  @IsOptional()
  @IsString()
  @Length(3, 12)
  corridorId?: string;

  @ApiPropertyOptional({ example: 'GBP', description: 'With receiveCountry, instead of corridorId' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  sendAsset?: string;

  @ApiPropertyOptional({ example: 'PK' })
  @IsOptional()
  @IsString()
  @Length(2, 2)
  receiveCountry?: string;

  /** MAJOR units as a decimal string — never a JSON number (ADR-006). */
  @ApiProperty({ example: '100.00', description: 'Amount to send, major units' })
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'sendAmount must be a positive decimal string' })
  sendAmount!: string;

  /**
   * Optional. Omitted, the quote returns **every** delivery method so the UI can
   * compare them — which is what screen 43's QuoteComparison is for.
   */
  @ApiPropertyOptional({ enum: ['wallet', 'bank', 'cash_pickup'] })
  @IsOptional()
  @IsIn(['wallet', 'bank', 'cash_pickup'])
  delivery?: 'wallet' | 'bank' | 'cash_pickup';
}

export class CreateRemittanceDto {
  @ApiProperty({ description: 'A quote id from POST /remit/quote' })
  @IsString()
  @Length(36, 36)
  quoteId!: string;

  /**
   * A saved payee, instead of typing the name and detail again.
   *
   * When given, the name and detail come from the saved row and the two fields
   * below are ignored — a client that could send a saved id *and* override the
   * account number would have found a way to make the address book lie about
   * where money went.
   */
  @ApiPropertyOptional({ description: 'A saved recipient id, instead of name + detail' })
  @IsOptional()
  @IsString()
  @Length(36, 36)
  recipientId?: string;

  @ApiPropertyOptional({ example: 'Ayesha Khan', description: 'Required unless recipientId is given' })
  @IsOptional()
  @IsString()
  @Length(2, 80)
  recipientName?: string;

  /**
   * Whatever the chosen delivery method needs: an IBAN for `bank`, a FinFusion
   * @tag or email for `wallet`, a phone number for `cash_pickup`.
   *
   * One field rather than three, because exactly one is meaningful and which
   * one is already decided by the quote's delivery method. Three nullable
   * fields would let a client send an IBAN for a cash pickup.
   */
  @ApiPropertyOptional({
    example: '@ayesha',
    description: 'IBAN, @tag/email, or phone — per delivery method. Required unless recipientId is given.',
  })
  @IsOptional()
  @IsString()
  @Length(3, 64)
  recipientDetail?: string;

  @ApiPropertyOptional({ example: 'Family support', maxLength: 140 })
  @IsOptional()
  @IsString()
  @Length(1, 140)
  reference?: string;

  /** Save this payee for next time. Ignored when `recipientId` is given. */
  @ApiPropertyOptional({ example: 'Ammi', description: 'Save under this nickname' })
  @IsOptional()
  @IsString()
  @Length(1, 40)
  saveAs?: string;
}

export class SaveRecipientDto {
  @ApiProperty({ example: 'GB-PK' })
  @IsString()
  @Length(3, 12)
  corridorId!: string;

  @ApiProperty({ enum: ['wallet', 'bank', 'cash_pickup'] })
  @IsIn(['wallet', 'bank', 'cash_pickup'])
  delivery!: 'wallet' | 'bank' | 'cash_pickup';

  @ApiProperty({ example: 'Ammi', description: 'What you call them' })
  @IsString()
  @Length(1, 40)
  nickname!: string;

  @ApiProperty({ example: 'Ayesha Khan', description: 'Their legal name, as the payout needs it' })
  @IsString()
  @Length(2, 80)
  fullName!: string;

  @ApiProperty({ example: 'PK36SCBL0000001123456702' })
  @IsString()
  @Length(3, 64)
  detail!: string;

  @ApiPropertyOptional({ example: 'Standard Chartered' })
  @IsOptional()
  @IsString()
  @Length(2, 60)
  bankName?: string;
}

export class UpdateRecipientDto {
  @ApiPropertyOptional({ example: 'Ammi (Karachi)' })
  @IsOptional()
  @IsString()
  @Length(1, 40)
  nickname?: string;

  @ApiPropertyOptional({ example: 'Ayesha Khan' })
  @IsOptional()
  @IsString()
  @Length(2, 80)
  fullName?: string;

  @ApiPropertyOptional({ example: 'Standard Chartered' })
  @IsOptional()
  @IsString()
  @Length(2, 60)
  bankName?: string;
}

export class ReleaseHoldDto {
  @ApiProperty({ enum: ['release', 'reject'] })
  @IsIn(['release', 'reject'])
  decision!: 'release' | 'reject';

  @ApiPropertyOptional({ example: 'Documents verified' })
  @IsOptional()
  @IsString()
  @Length(3, 200)
  note?: string;
}
