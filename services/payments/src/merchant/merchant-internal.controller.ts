import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import type { EventEnvelope } from '@finfusion/events';
import { MerchantPaymentsService } from './merchant-payments.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES = ['checkout', 'api', 'link', 'button', 'pos', 'invoice', 'subscription'];

function assertInternal(key: string | undefined): void {
  const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
  if (key !== expected) throw new UnauthorizedException('Invalid internal key');
}

function uuid(value: unknown, name: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new BadRequestException(`${name} must be a uuid`);
  return value;
}

function minor(value: unknown, name: string): bigint {
  if (typeof value !== 'string' || !/^[1-9]\d{0,36}$/.test(value)) {
    throw new BadRequestException(`${name} must be a positive integer string of minor units`);
  }
  return BigInt(value);
}

/**
 * The merchant service's route into a customer's limits and feed (M06, ADR-015).
 * Internal only; no gateway prefix reaches `/internal`.
 */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/merchant-payments')
export class MerchantPaymentsInternalController {
  constructor(private readonly payments: MerchantPaymentsService) {}

  @Post('authorize')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check a customer’s limits for a wallet payment to a merchant and record it pending (internal)' })
  authorize(@Headers('x-internal-key') key: string | undefined, @Body() body: Record<string, unknown>) {
    assertInternal(key);
    const source = typeof body?.source === 'string' ? body.source : '';
    if (!SOURCES.includes(source)) throw new BadRequestException(`source must be one of: ${SOURCES.join(', ')}`);
    if (typeof body?.asset !== 'string' || !/^[A-Z]{3}$/.test(body.asset)) throw new BadRequestException('asset must be a fiat code');
    if (typeof body?.merchantName !== 'string' || body.merchantName.length < 1) throw new BadRequestException('merchantName is required');
    return this.payments.authorize({
      paymentId: uuid(body.paymentId, 'paymentId'),
      userId: uuid(body.userId, 'userId'),
      tier: typeof body.tier === 'string' ? body.tier : undefined,
      hasStepUp: body.hasStepUp === true,
      merchantId: uuid(body.merchantId, 'merchantId'),
      merchantName: body.merchantName.slice(0, 60),
      source,
      description: typeof body.description === 'string' ? body.description.slice(0, 200) : null,
      asset: body.asset,
      amountMinor: minor(body.amountMinor, 'amountMinor'),
    });
  }

  @Post(':paymentId/complete')
  @HttpCode(200)
  @ApiOperation({ summary: 'The ledger moved: mark it completed (internal)' })
  complete(
    @Headers('x-internal-key') key: string | undefined,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() body: { entryId?: string },
  ) {
    assertInternal(key);
    return this.payments.complete(paymentId, uuid(body?.entryId, 'entryId'));
  }

  @Post(':paymentId/fail')
  @HttpCode(200)
  @ApiOperation({ summary: 'It did not happen: stop counting it against the limits (internal)' })
  fail(
    @Headers('x-internal-key') key: string | undefined,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() body: { reason?: string },
  ) {
    assertInternal(key);
    if (typeof body?.reason !== 'string' || body.reason.length < 1) throw new BadRequestException('reason is required');
    return this.payments.fail(paymentId, body.reason);
  }

  @Post(':paymentId/refunds')
  @HttpCode(200)
  @ApiOperation({ summary: 'A refund reached the customer’s wallet (internal)' })
  refund(
    @Headers('x-internal-key') key: string | undefined,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() body: { refundId?: string; amountMinor?: string; entryId?: string },
  ) {
    assertInternal(key);
    return this.payments.recordRefund(paymentId, {
      refundId: uuid(body?.refundId, 'refundId'),
      amountMinor: minor(body?.amountMinor, 'amountMinor'),
      entryId: uuid(body?.entryId, 'entryId'),
    });
  }
}

/** The merchant service, telling the owner's feed that a withdrawal arrived (P6.7, S29). */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/merchant-withdrawals')
export class MerchantWithdrawalsInternalController {
  constructor(private readonly payments: MerchantPaymentsService) {}

  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'A business withdrawal reached its owner’s wallet: list it in their feed (internal)' })
  record(@Headers('x-internal-key') key: string | undefined, @Body() body: Record<string, unknown>) {
    assertInternal(key);
    if (typeof body?.asset !== 'string' || !/^[A-Z]{3}$/.test(body.asset)) throw new BadRequestException('asset must be a fiat code');
    if (typeof body?.merchantName !== 'string' || body.merchantName.length < 1) throw new BadRequestException('merchantName is required');
    return this.payments.recordWithdrawal({
      withdrawalId: uuid(body.withdrawalId, 'withdrawalId'),
      userId: uuid(body.userId, 'userId'),
      merchantId: uuid(body.merchantId, 'merchantId'),
      merchantName: body.merchantName.slice(0, 60),
      asset: body.asset,
      amountMinor: minor(body.amountMinor, 'amountMinor'),
      entryId: uuid(body.entryId, 'entryId'),
    });
  }
}

/** card-issuing's relay, delivering card money movements into the feed (the P5.11 gap). */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/activity')
export class ActivityInternalController {
  constructor(private readonly payments: MerchantPaymentsService) {}

  @Post('card-events')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record a card capture, refund or chargeback in the activity feed (internal)' })
  cardEvent(@Headers('x-internal-key') key: string | undefined, @Body() envelope: EventEnvelope) {
    assertInternal(key);
    return this.payments.ingestCardEvent(envelope);
  }
}
