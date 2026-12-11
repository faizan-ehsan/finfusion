import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/*
 * Request shapes for the acquiring routes.
 *
 * Declared loosely on purpose — types and lengths only. The rules that need a
 * reason ("more decimal places than this currency", "the smallest payment is
 * 0.50 USD", "https only in live mode") live in the services, which say which
 * rule and which field; class-validator's messages cannot. What these classes
 * add is the whitelist: a field nobody declared is refused rather than
 * silently ignored, so a typo in an integration fails loudly on day one.
 */

const METHODS = ['wallet', 'card'] as const;

export class CheckoutLineItemDto {
  @ApiProperty({ example: 'Masala chai' }) name!: string;
  @ApiPropertyOptional({ example: 2 }) quantity?: number;
  @ApiProperty({ example: '3.50', description: 'Major units, as a decimal string' }) unitAmount!: string;
}

export class CreateCheckoutSessionDto {
  @ApiPropertyOptional({ example: '25.00', description: 'Major units. Optional when lineItems are given — they are totalled.' })
  @IsOptional()
  @IsString()
  amount?: string;

  @ApiPropertyOptional({ example: 'USD', description: 'Defaults to the business’s default currency' })
  @IsOptional()
  @IsString()
  asset?: string;

  @ApiPropertyOptional({ maxLength: 200 }) @IsOptional() @IsString() @MaxLength(200) description?: string;

  @ApiPropertyOptional({ type: [CheckoutLineItemDto] }) @IsOptional() @IsArray() lineItems?: CheckoutLineItemDto[];

  @ApiPropertyOptional({ description: 'Your own order id — shown on the order and in webhooks' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  orderReference?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() customerId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(254) customerEmail?: string;

  @ApiPropertyOptional({ enum: METHODS, isArray: true }) @IsOptional() @IsArray() allowedMethods?: string[];

  @ApiPropertyOptional({ description: 'Ask the customer to save this method so you can charge it later (a mandate)' })
  @IsOptional()
  @IsBoolean()
  savePaymentMethod?: boolean;

  @ApiPropertyOptional({ description: 'https (or http://localhost in test mode). `session_id` is appended.' })
  @IsOptional()
  @IsString()
  successUrl?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() cancelUrl?: string;

  @ApiPropertyOptional({ description: 'Up to 20 string pairs of your own' }) @IsOptional() @IsObject() metadata?: Record<string, string>;

  @ApiPropertyOptional({ minimum: 5, maximum: 1440, description: 'Defaults to the checkout settings (60)' })
  @IsOptional()
  @IsInt()
  expiresInMinutes?: number;
}

export class CheckoutPayDto {
  @ApiProperty({ enum: METHODS }) @IsIn(METHODS) method!: 'wallet' | 'card';
  @ApiPropertyOptional({ description: 'One of your FinFusion cards — its id, never its number' }) @IsOptional() @IsUUID() cardId?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() savePaymentMethod?: boolean;
  @ApiPropertyOptional({ enum: ['online', 'tap'], description: '`tap` at an in-store checkout only' })
  @IsOptional()
  @IsIn(['online', 'tap'])
  presentment?: 'online' | 'tap';
}

export class CheckoutTestPayDto {
  @ApiProperty({ enum: METHODS }) @IsIn(METHODS) method!: 'wallet' | 'card';
  @ApiProperty({ enum: ['succeed', 'decline', 'three_ds'] }) @IsIn(['succeed', 'decline', 'three_ds']) outcome!: 'succeed' | 'decline' | 'three_ds';
  @ApiPropertyOptional() @IsOptional() @IsUUID() cardId?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() savePaymentMethod?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(254) email?: string;
}

export class CheckoutTestConfirmDto {
  @ApiPropertyOptional({ example: '424242' }) @IsOptional() @IsString() @MaxLength(12) code?: string;
  @ApiPropertyOptional({ enum: ['approve', 'deny'] }) @IsOptional() @IsIn(['approve', 'deny']) decision?: 'approve' | 'deny';
}

export class CheckoutOpenAmountDto {
  @ApiPropertyOptional({ description: 'Required when the link or button lets the customer choose the amount' })
  @IsOptional()
  @IsString()
  amount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(254) email?: string;
}

export class MandateChargeDto {
  @ApiProperty({ description: 'The saved method (mandate) to charge' }) @IsString() mandateId!: string;
  @ApiProperty({ example: '9.99' }) @IsString() amount!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) orderReference?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() metadata?: Record<string, string>;
  @ApiPropertyOptional({ enum: ['succeed', 'decline'], description: 'Test mode only' })
  @IsOptional()
  @IsIn(['succeed', 'decline'])
  testOutcome?: 'succeed' | 'decline';
}

export class MerchantRefundDto {
  @ApiProperty() @IsString() paymentId!: string;
  @ApiPropertyOptional({ description: 'Major units. Omit to refund everything still refundable.' }) @IsOptional() @IsString() amount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) reason?: string;
}

export class MerchantPortalRefundDto {
  @ApiPropertyOptional() @IsOptional() @IsString() amount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) reason?: string;
}

export class MerchantCustomerDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(254) email?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @ApiPropertyOptional({ description: 'Your own id for this customer; unique per business and mode' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  externalRef?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() metadata?: Record<string, string>;
}

export class OrderFulfillmentDto {
  @ApiProperty({ enum: ['unfulfilled', 'fulfilled', 'canceled'] }) @IsIn(['unfulfilled', 'fulfilled', 'canceled']) status!: string;
}

export class MerchantOrderNoteDto {
  @ApiProperty({ maxLength: 1000 }) @IsString() @MaxLength(1000) text!: string;
}

export class MerchantLinkDto {
  @ApiPropertyOptional({ enum: ['link', 'static_qr'] }) @IsOptional() @IsIn(['link', 'static_qr']) kind?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) title?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional({ description: 'A fixed amount — or leave empty and give a range' }) @IsOptional() @IsString() amount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() minAmount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() maxAmount?: string;
  @ApiPropertyOptional({ enum: METHODS, isArray: true }) @IsOptional() @IsArray() allowedMethods?: string[];
  @ApiPropertyOptional() @IsOptional() @IsInt() maxUses?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() expiresAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() successUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class PayButtonDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) name?: string;
  @ApiPropertyOptional({ enum: ['pay', 'buy', 'donate', 'checkout', 'book'] }) @IsOptional() @IsString() label?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() amount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() minAmount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() maxAmount?: string;
  @ApiPropertyOptional({ enum: METHODS, isArray: true }) @IsOptional() @IsArray() allowedMethods?: string[];
  @ApiPropertyOptional({ description: 'Exact origins the button may be used from, e.g. https://shop.example' })
  @IsOptional()
  @IsArray()
  allowedOrigins?: string[];
  @ApiPropertyOptional({ description: '{ color: brand|black|white|blue, shape: rect|pill, size: small|medium|large }' })
  @IsOptional()
  @IsObject()
  style?: Record<string, string>;
  @ApiPropertyOptional() @IsOptional() @IsString() successUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() active?: boolean;
}

export class MerchantPosSessionDto {
  @ApiProperty({ example: '12.50' }) @IsString() amount!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiPropertyOptional({ description: 'The till’s receipt number' }) @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @ApiPropertyOptional({ enum: METHODS, isArray: true }) @IsOptional() @IsArray() allowedMethods?: string[];
}

export class CheckoutSettingsDto {
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() logoUrl?: string | null;
  @ApiPropertyOptional({ nullable: true, example: '#4F46E5' }) @IsOptional() @IsString() accentColor?: string | null;
  @ApiPropertyOptional({ enum: METHODS, isArray: true }) @IsOptional() @IsArray() defaultMethods?: string[];
  @ApiPropertyOptional({ minimum: 5, maximum: 1440 }) @IsOptional() @IsInt() sessionTtlMinutes?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() collectEmail?: boolean;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(280) customMessage?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() termsUrl?: string | null;
}
