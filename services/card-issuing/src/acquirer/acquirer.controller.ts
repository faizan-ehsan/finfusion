import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, MinLength } from 'class-validator';
import { Public, SkipThrottle } from '@finfusion/platform';
import { AuthorizationsService } from '../authorizations/authorizations.service.js';
import { IdempotencyService } from '../network/idempotency.service.js';
import { AcquirerService, networkMerchantId } from './acquirer.service.js';

const AMOUNT = /^\d+(\.\d{1,8})?$/;

export class RegisterMerchantDto {
  @ApiProperty() @IsString() @Length(2, 60) name!: string;
  @ApiProperty({ example: '5812' }) @Matches(/^[0-9]{4}$/) mcc!: string;
  @ApiProperty({ example: 'PK' }) @Matches(/^[A-Z]{2}$/) country!: string;
}

export class MerchantInitiatedDto {
  @ApiProperty({ description: 'The saved card’s network token' }) @IsString() @MinLength(8) token!: string;
  @ApiProperty() @Matches(AMOUNT) amount!: string;
  @ApiProperty() @Matches(/^[A-Z]{3}$/) asset!: string;
}

export class CardholderInitiatedDto {
  @ApiProperty({ description: 'The cardholder, already signed in at the checkout' }) @IsUUID() userId!: string;
  @ApiProperty({ description: 'The card they chose — its id, never its token' }) @IsUUID() cardId!: string;
  @ApiProperty() @Matches(AMOUNT) amount!: string;
  @ApiProperty() @Matches(/^[A-Z]{3}$/) asset!: string;
  @ApiPropertyOptional({ description: 'Return a credential-on-file token so the merchant can charge this card later' })
  @IsOptional()
  @IsBoolean()
  storeCredential?: boolean;
  @ApiPropertyOptional({
    enum: ['online', 'contactless'],
    description: 'contactless for a tap at a FinFusion point of sale — the card’s contactless control then applies',
  })
  @IsOptional()
  @IsIn(['online', 'contactless'])
  channel?: 'online' | 'contactless';
}

export class CardholderVerifyDto {
  @ApiProperty({ description: 'The cardholder, signed in and stepped up at the merchant service' }) @IsUUID() userId!: string;
  @ApiProperty({ description: 'The card they chose — its id, never its token' }) @IsUUID() cardId!: string;
  @ApiProperty({ description: 'The currency the merchant will charge in' }) @Matches(/^[A-Z]{3}$/) asset!: string;
}

export class AcquirerCaptureDto {
  @ApiProperty() @IsString() authorizationId!: string;
  @ApiPropertyOptional() @IsOptional() @Matches(AMOUNT) amount?: string;
}

export class AcquirerVoidDto {
  @ApiProperty() @IsString() authorizationId!: string;
}

export class AcquirerRefundDto {
  @ApiProperty() @IsString() captureId!: string;
  @ApiPropertyOptional() @IsOptional() @Matches(AMOUNT) amount?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) reason?: string;
}

export class AcquirerChargebackDto {
  @ApiProperty() @IsString() captureId!: string;
  @ApiPropertyOptional() @IsOptional() @Matches(AMOUNT) amount?: string;
  @ApiProperty() @IsString() @MaxLength(10) reasonCode!: string;
  @ApiProperty() @IsString() @MaxLength(200) reason!: string;
  @ApiPropertyOptional({ enum: ['customer', 'network'] }) @IsOptional() @IsIn(['customer', 'network']) source?: string;
}

/**
 * The merchant service acting as FinFusion's acquirer (M06). Internal only —
 * no gateway prefix reaches `/internal` — and every route is scoped to one
 * merchant: the acquirer caller it builds can act on authorizations made at
 * `ffm-<merchantId>` and at nothing else, enforced in `AuthorizationsService`,
 * not here.
 *
 * Idempotency-Key on every money route, stored against the merchant's id, for
 * the reason P5.10 gave for the network routes: a retried capture must not
 * capture twice.
 */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/acquirer/merchants/:merchantId')
export class AcquirerController {
  constructor(
    private readonly acquirer: AcquirerService,
    private readonly auth: AuthorizationsService,
    private readonly idem: IdempotencyService,
  ) {}

  @Put()
  @ApiOperation({ summary: 'Register or update a FinFusion merchant on the network (internal)' })
  register(
    @Headers('x-internal-key') key: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: RegisterMerchantDto,
  ) {
    this.assertInternal(key);
    return this.acquirer.registerMerchant(merchantId, dto);
  }

  @Post('authorize')
  @HttpCode(200)
  @ApiOperation({ summary: 'Charge a card the cardholder saved with this merchant — merchant-initiated, no 3DS (internal)' })
  authorize(
    @Headers('x-internal-key') key: string | undefined,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: MerchantInitiatedDto,
  ) {
    this.assertInternal(key);
    const caller = { acquirer: networkMerchantId(merchantId) };
    return this.idem.run(merchantId, 'authorize', idemKey, dto, () =>
      this.auth.authorize(
        {
          token: dto.token,
          merchantId: caller.acquirer,
          amount: dto.amount,
          asset: dto.asset,
          channel: 'online',
          initiatedBy: 'merchant',
        },
        caller,
      ),
    );
  }

  /**
   * A cardholder paying at a FinFusion checkout (M06): cardholder-initiated,
   * so 3-D Secure applies exactly as at any merchant, and the answer may be a
   * challenge the cardholder then answers on `/3ds/verify` with their own token.
   *
   * Not on `/card-network/authorize`, which is the simulator's route and goes
   * dark when the simulator flag is off — accepting payments at a FinFusion
   * merchant is the product, not a simulation of one. The merchant service has
   * authenticated the customer; the card must be theirs, checked here.
   *
   * With `storeCredential`, the answer carries the card's network token for a
   * credential-on-file mandate — how a real network hands a merchant the right
   * to charge a card again without the cardholder present (MIT, above).
   */
  @Post('cardholder-authorize')
  @HttpCode(200)
  @ApiOperation({ summary: 'Authorize a cardholder’s payment at this merchant — 3-D Secure applies (internal)' })
  cardholderAuthorize(
    @Headers('x-internal-key') key: string | undefined,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: CardholderInitiatedDto,
  ) {
    this.assertInternal(key);
    return this.idem.run(merchantId, 'authorize', idemKey, dto, async () => {
      const card = await this.acquirer.cardholderCard(dto.userId, dto.cardId);
      const result = await this.auth.authorize(
        {
          token: card.networkToken,
          merchantId: networkMerchantId(merchantId),
          amount: dto.amount,
          asset: dto.asset,
          channel: dto.channel ?? 'online',
          initiatedBy: 'cardholder',
        },
        dto.userId,
      );
      return {
        ...result,
        card: { last4: card.last4, scheme: card.scheme },
        credential: dto.storeCredential
          ? { token: card.networkToken, last4: card.last4, scheme: card.scheme, expMonth: card.expMonth, expYear: card.expYear }
          : null,
      };
    });
  }

  /**
   * Keep a card on file without charging it (a free trial, P6.6): a zero-amount
   * account check under the card's real controls, answered with the
   * credential-on-file token when it passes. Nothing is held or posted.
   */
  @Post('cardholder-verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify a cardholder’s card for credential-on-file — zero amount, no hold (internal)' })
  cardholderVerify(
    @Headers('x-internal-key') key: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: CardholderVerifyDto,
  ) {
    this.assertInternal(key);
    return this.acquirer.verifyCardholderCard(merchantId, dto);
  }

  @Get('authorizations/:authorizationId')
  @ApiOperation({ summary: 'An authorization made at this merchant (internal)' })
  read(
    @Headers('x-internal-key') key: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('authorizationId', ParseUUIDPipe) authorizationId: string,
  ) {
    this.assertInternal(key);
    return this.acquirer.authorization(merchantId, authorizationId);
  }

  @Post('capture')
  @HttpCode(200)
  @ApiOperation({ summary: 'Capture an authorization made at this merchant (internal)' })
  capture(
    @Headers('x-internal-key') key: string | undefined,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: AcquirerCaptureDto,
  ) {
    this.assertInternal(key);
    return this.idem.run(merchantId, 'capture', idemKey, dto, () =>
      this.auth.capture(dto.authorizationId, dto.amount, { acquirer: networkMerchantId(merchantId) }),
    );
  }

  @Post('void')
  @HttpCode(200)
  @ApiOperation({ summary: 'Release an uncaptured authorization made at this merchant (internal)' })
  void(
    @Headers('x-internal-key') key: string | undefined,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: AcquirerVoidDto,
  ) {
    this.assertInternal(key);
    return this.idem.run(merchantId, 'void', idemKey, dto, () =>
      this.auth.void(dto.authorizationId, { acquirer: networkMerchantId(merchantId) }),
    );
  }

  @Post('refund')
  @HttpCode(200)
  @ApiOperation({ summary: 'Return captured money to the cardholder (internal)' })
  refund(
    @Headers('x-internal-key') key: string | undefined,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: AcquirerRefundDto,
  ) {
    this.assertInternal(key);
    return this.idem.run(merchantId, 'refund', idemKey, dto, () =>
      this.auth.refund(dto.captureId, dto.amount, dto.reason, { acquirer: networkMerchantId(merchantId) }),
    );
  }

  /**
   * A dispute the merchant lost, returned to the cardholder through the card
   * network (S20) — the card side of S28 (P6.8).
   */
  @Post('chargeback')
  @HttpCode(200)
  @ApiOperation({ summary: 'Return a lost dispute to the cardholder as a chargeback (internal)' })
  chargeback(
    @Headers('x-internal-key') key: string | undefined,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: AcquirerChargebackDto,
  ) {
    this.assertInternal(key);
    return this.idem.run(merchantId, 'chargeback', idemKey, dto, () =>
      this.auth.chargeback(dto.captureId, dto.amount, dto.reasonCode, dto.reason, { acquirer: networkMerchantId(merchantId) }),
    );
  }

  /**
   * S30 — the merchant won the dispute behind a cardholder's chargeback, so the
   * money goes back to the network (P6.8). Keyed by the chargeback: asking
   * twice answers the first reversal.
   */
  @Post('chargebacks/:chargebackId/reverse')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reverse a cardholder chargeback the merchant won (internal)' })
  reverseChargeback(
    @Headers('x-internal-key') key: string | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('chargebackId', ParseUUIDPipe) chargebackId: string,
  ) {
    this.assertInternal(key);
    return this.auth.reverseChargeback(chargebackId, { acquirer: networkMerchantId(merchantId) });
  }

  private assertInternal(key: string | undefined): void {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
  }
}
