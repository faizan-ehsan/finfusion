import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Throttle, type AuthUser } from '@finfusion/platform';
import { P2pService } from './p2p.service.js';
import { SendP2pDto } from './p2p.dto.js';

@ApiTags('payments')
@ApiBearerAuth()
@Controller('payments')
export class P2pController {
  constructor(private readonly p2p: P2pService) {}

  /**
   * Title fetch (M03 §1). Throttled hard: it accepts an email or phone number,
   * so an unthrottled version would be a directory-enumeration endpoint.
   */
  @Get('resolve')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: "Resolve a handle to a recipient and show their name before sending" })
  @ApiQuery({ name: 'handle', example: '@ayesha' })
  resolve(@Query('handle') handle?: string) {
    if (!handle) throw new BadRequestException('handle query parameter is required');
    return this.p2p.resolve(handle);
  }

  @Post('p2p')
  @HttpCode(201)
  @ApiOperation({ summary: 'Send money to another FinFusion user (idempotent)' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description:
      'Client-generated key, unique per payment attempt. Replaying the same key returns the ' +
      'original payment instead of sending twice; reusing it with different details is a 409.',
  })
  send(
    @CurrentUser() user: AuthUser,
    @Body() dto: SendP2pDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // Mandatory, not optional-with-a-fallback: generating a key server-side
    // would make every network retry a fresh payment, which is the exact
    // failure this header exists to prevent (api-standards §5).
    if (!idempotencyKey || idempotencyKey.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }
    return this.p2p.send(
      {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        idempotencyKey,
      },
      dto,
    );
  }

  /**
   * Refund a payment you received.
   *
   * No `Idempotency-Key` header, unlike every other money-moving endpoint here:
   * the key is derived from the payment being refunded, so the client cannot
   * generate a fresh one and accidentally refund twice. Pressing the button
   * again replays the first refund.
   */
  @Post(':id/refund')
  @HttpCode(201)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Send a received payment back to whoever sent it' })
  refund(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.p2p.refund(user.sub, id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one payment (sender or recipient only)' })
  async one(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const row = await this.p2p.get(user.sub, id);
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      asset: row.asset,
      amountMinor: row.amountMinor,
      feeMinor: row.feeMinor,
      note: row.note,
      entryId: row.entryId,
      direction: row.fromUserId === user.sub ? 'out' : 'in',
      counterpartyId: row.fromUserId === user.sub ? row.toUserId : row.fromUserId,
      failureReason: row.failureReason,
      createdAt: row.createdAt,
    };
  }
}
